import {
  Modality,
  type LiveConnectConfig,
  type LiveServerMessage,
} from '@google/genai';
import type {
  ContextMessage,
  LanguageCode,
  PartnerProfile,
  SpeakerGender,
  ToneRegister,
} from './shared/types/translator.ts';
import {
  buildGeminiLiveNativeS2SInstruction,
  GEMINI_LIVE_NATIVE_FULL_MODEL_ID,
  GEMINI_LIVE_NATIVE_S2S_API_MODEL,
  GEMINI_LIVE_NATIVE_S2S_VOICE,
  resolveGeminiLiveNativeLanguageCodes,
} from './shared/utils/geminiLiveNativeLogic.ts';
import {
  resamplePcm16Base64ForDuplex,
  resolveDuplexLanguagePair,
} from './shared/utils/geminiLiveDuplexLogic.ts';
import { LIVE_CONTEXT_WINDOW_COMPRESSION } from './shared/utils/liveProtocolLogic.ts';
import type {
  ClientPlaybackStateEvent,
  SanitizedAmbientUpdate,
  SanitizedGatheringSpeakerUpdate,
  SanitizedMemoryUpdate,
} from './shared/utils/liveProtocolLogic.ts';
import { getGeminiBetaClient } from './geminiClient.ts';
import type {
  ConnectUnifiedLiveBridgeOptions,
  LivePlaybackProgressEvent,
  LiveTurnLanguagePair,
  SonioxLiveBridgeController,
} from './liveBridgeTypes.ts';
import {
  decodedBase64ByteLength,
  evaluateLiveOutputGate,
  LIVE_AUDIO_HOLD_BUDGET_MS,
  MAX_PENDING_BASE64_AUDIO_BYTES,
  shouldReleaseLiveOutputBuffer,
} from './liveOutputGate.ts';

export interface GeminiLiveNativeSessionLike {
  sendRealtimeInput(params: {
    audio?: { data: string; mimeType: string };
    audioStreamEnd?: boolean;
    activityStart?: Record<string, never>;
    activityEnd?: Record<string, never>;
  }): void;
  close(): void;
}

export interface OpenGeminiLiveNativeSessionParams {
  model: string;
  config: LiveConnectConfig;
  callbacks: {
    onopen?: () => void;
    onmessage: (message: LiveServerMessage) => void;
    onerror?: (err: unknown) => void;
    onclose?: (ev: { code?: number; reason?: string }) => void;
  };
}

export type OpenGeminiLiveNativeSessionFn = (
  params: OpenGeminiLiveNativeSessionParams
) => Promise<GeminiLiveNativeSessionLike>;

export interface GeminiLiveNativeBridgeOptions
  extends ConnectUnifiedLiveBridgeOptions {
  /** Deterministic test seam. */
  openGeminiLiveNativeSession?: OpenGeminiLiveNativeSessionFn;
}

const GEMINI_LIVE_NATIVE_CONNECT_TIMEOUT_MS = 12_000;
const GEMINI_LIVE_NATIVE_OUTPUT_FALLBACK_MS = 2000;
const GEMINI_LIVE_NATIVE_INPUT_ONLY_SETTLE_MS = 1500;
const GEMINI_LIVE_NATIVE_INTERRUPTED_SETTLE_MS = 500;
const MAX_NATIVE_HELD_AUDIO_CHUNKS = 32;
const GEMINI_LIVE_NATIVE_IDLE_ROTATION_AGE_MS = 8 * 60 * 1000;
const GEMINI_LIVE_NATIVE_IDLE_ROTATION_MAX_TURNS = 10;
const GEMINI_LIVE_NATIVE_INPUT_MIME_TYPE = 'audio/pcm;rate=16000';

function closeQuietly(
  session: GeminiLiveNativeSessionLike | null | undefined
): void {
  try {
    session?.close();
  } catch {
    // ignore
  }
}

function hasAudiblePcm16Base64(base64: string, minRms = 0.003): boolean {
  const pcm = Buffer.from(base64, 'base64');
  // Preserve behavior for short synthetic fixtures / truncated frames; only
  // full PCM16 frames (>= 64 bytes) can be classified as digital near-silence.
  if (pcm.length < 64) return true;
  const sampleCount = pcm.length >> 1;
  if (sampleCount === 0) return false;
  const step = sampleCount > 64 ? 4 : 1;
  let sumSq = 0;
  let counted = 0;
  for (let i = 0; i + 1 < pcm.length; i += step * 2) {
    const sample = pcm.readInt16LE(i) / 32768;
    sumSq += sample * sample;
    counted += 1;
  }
  return counted > 0 && Math.sqrt(sumSq / counted) >= minRms;
}

async function defaultOpenGeminiLiveNativeSession(
  params: OpenGeminiLiveNativeSessionParams
): Promise<GeminiLiveNativeSessionLike> {
  const ai = getGeminiBetaClient();
  let settled = false;
  let handedOff = false;
  let session: GeminiLiveNativeSessionLike | null = null;
  const earlyMessages: LiveServerMessage[] = [];

  return await new Promise<GeminiLiveNativeSessionLike>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      closeQuietly(session);
      reject(
        new Error(
          `Gemini Live 1 Full (${params.model}) setup timed out after ${GEMINI_LIVE_NATIVE_CONNECT_TIMEOUT_MS}ms.`
        )
      );
    }, GEMINI_LIVE_NATIVE_CONNECT_TIMEOUT_MS);

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      closeQuietly(session);
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    ai.live
      .connect({
        model: params.model,
        config: params.config,
        callbacks: {
          onopen: () => params.callbacks.onopen?.(),
          onmessage: (message) => {
            if (!handedOff) {
              earlyMessages.push(message);
              return;
            }
            params.callbacks.onmessage(message);
          },
          onerror: (err) => {
            if (!settled) {
              fail(
                err instanceof Error
                  ? err
                  : new Error(
                      (err as { message?: string } | undefined)?.message ||
                        `Gemini Live 1 Full (${params.model}) handshake error.`
                    )
              );
              return;
            }
            params.callbacks.onerror?.(err);
          },
          onclose: (ev) => {
            if (!settled) {
              fail(
                new Error(
                  `Gemini Live 1 Full (${params.model}) closed during setup (code=${
                    (ev as { code?: number } | undefined)?.code ?? 'unknown'
                  }).`
                )
              );
              return;
            }
            params.callbacks.onclose?.(ev);
          },
        },
      })
      .then((liveSession) => {
        if (settled) {
          closeQuietly(liveSession);
          return;
        }
        settled = true;
        handedOff = true;
        clearTimeout(timer);
        session = liveSession as unknown as GeminiLiveNativeSessionLike;
        resolve(session);
        if (earlyMessages.length > 0) {
          const queued = earlyMessages.splice(0);
          queueMicrotask(() => {
            for (const message of queued) {
              params.callbacks.onmessage(message);
            }
          });
        }
      })
      .catch((err) => fail(err));
  });
}

interface NativeTurn {
  id: number;
  inputText: string;
  provisionalInputText: string;
  outputText: string;
  pendingAudio: string[];
  pendingAudioBytes: number;
  bufferedTranscriptChunks: string[];
  openingBufferOpen: boolean;
  outputValidated: boolean;
  guardrailRejected: boolean;
  hasAudio: boolean;
  hasModelActivity: boolean;
  cancelled: boolean;
  completed: boolean;
  completionTimer: ReturnType<typeof setTimeout> | null;
  inputOnlyTimer: ReturnType<typeof setTimeout> | null;
  audioTargetTimer: ReturnType<typeof setTimeout> | null;
}

export async function connectGeminiLiveNativeBridge(
  options: GeminiLiveNativeBridgeOptions
): Promise<SonioxLiveBridgeController> {
  const { params, isAborted } = options;
  const apiKey =
    options.geminiApiKey?.trim() || process.env.GEMINI_API_KEY?.trim() || '';
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Please check your Secrets settings.'
    );
  }
  const openSessionFn =
    options.openGeminiLiveNativeSession ?? defaultOpenGeminiLiveNativeSession;
  const inputSampleRate = params.inputSampleRate === 8000 ? 8000 : 16000;
  const buildNativeInstruction = () =>
    buildGeminiLiveNativeS2SInstruction({
      direction: params.direction,
      partnerLang: params.partnerLang,
      tone: params.tone,
      enSpeakerName: params.enSpeakerName,
      thSpeakerName: params.thSpeakerName,
      scenePreset: params.scenePreset,
      sessionGlossary: params.sessionGlossary,
      speakerMemory: params.speakerMemory,
      partnerProfile: params.partnerProfile,
    });
  const buildNativeConfig = (instruction: string): LiveConnectConfig => ({
      responseModalities: [Modality.AUDIO],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName: GEMINI_LIVE_NATIVE_S2S_VOICE },
        },
      },
      systemInstruction: instruction,
      inputAudioTranscription: {
        languageCodes: resolveGeminiLiveNativeLanguageCodes(
          params.direction,
          params.partnerLang
        ),
      },
      outputAudioTranscription: {},
      contextWindowCompression: {
        triggerTokens: LIVE_CONTEXT_WINDOW_COMPRESSION.triggerTokens,
        slidingWindow: {
          targetTokens:
            LIVE_CONTEXT_WINDOW_COMPRESSION.slidingWindow.targetTokens,
        },
      },
      ...(params.turnMode === 'manual'
        ? {
            realtimeInputConfig: {
              automaticActivityDetection: { disabled: true },
            },
          }
        : {}),
  });
  let currentInstruction = buildNativeInstruction();
  let config = buildNativeConfig(currentInstruction);

  let closed = false;
  let outputMuted = Boolean(params.textOnly);
  let nextTurnId = 1;
  let currentTurn: NativeTurn | null = null;
  let session: GeminiLiveNativeSessionLike | null = null;
  let manualActivityOpen = false;
  let suppressOutputUntilTurnComplete = false;
  let sessionOpenedAt = Date.now();
  let completedTurnsSinceRotate = 0;
  let activeSessionGeneration = 0;
  let isPlaybackActive = false;
  let sessionRotationInFlight = false;
  let pendingConfigRotate = false;
  let idleRotationTimer: ReturnType<typeof setTimeout> | null = null;
  const initialDevConfig = { ...(params.devConfig ?? {}) };
  const pendingRestartKeys = new Set<string>();
  const restartAck = () => ({
    appliedDevConfig: {},
    pendingRestartKeys: Array.from(pendingRestartKeys),
  });
  let currentTone: ToneRegister = params.tone;
  let currentEnGender: SpeakerGender = params.enSpeakerGender;
  let currentThGender: SpeakerGender = params.thSpeakerGender;

  const isInactive = () => closed || isAborted();

  const knownTerms = (): string[] =>
    [
      params.enSpeakerName,
      params.thSpeakerName,
      ...(params.speakerMemory?.vocabulary ?? []),
      ...(params.sessionGlossary
        ? params.sessionGlossary.split(/[,;\n]/).map((term) => term.trim())
        : []),
    ].filter(
      (term): term is string => typeof term === 'string' && term.trim().length >= 2
    );

  const clearPendingAudio = (turn: NativeTurn) => {
    turn.pendingAudio.length = 0;
    turn.pendingAudioBytes = 0;
    if (turn.audioTargetTimer) {
      clearTimeout(turn.audioTargetTimer);
      turn.audioTargetTimer = null;
    }
  };

  const clearTurnTimers = (turn: NativeTurn) => {
    if (turn.completionTimer) {
      clearTimeout(turn.completionTimer);
      turn.completionTimer = null;
    }
    if (turn.inputOnlyTimer) {
      clearTimeout(turn.inputOnlyTimer);
      turn.inputOnlyTimer = null;
    }
    if (turn.audioTargetTimer) {
      clearTimeout(turn.audioTargetTimer);
      turn.audioTargetTimer = null;
    }
  };

  const getTurnLangs = (turn: NativeTurn): LiveTurnLanguagePair =>
    resolveDuplexLanguagePair({
      direction: params.direction,
      partnerLang: params.partnerLang,
      sourceText: turn.inputText || turn.provisionalInputText,
      outputText: turn.outputText,
    });

  const updateTurnLangs = (turn: NativeTurn): LiveTurnLanguagePair =>
    getTurnLangs(turn);

  const createTurn = (): NativeTurn => {
    const turn: NativeTurn = {
      id: nextTurnId++,
      inputText: '',
      provisionalInputText: '',
      outputText: '',
      pendingAudio: [],
      pendingAudioBytes: 0,
      bufferedTranscriptChunks: [],
      openingBufferOpen: true,
      outputValidated: false,
      guardrailRejected: false,
      hasAudio: false,
      hasModelActivity: false,
      cancelled: false,
      completed: false,
      completionTimer: null,
      inputOnlyTimer: null,
      audioTargetTimer: null,
    };
    currentTurn = turn;
    return turn;
  };

  const validateTurnOutput = (
    turn: NativeTurn,
    isFinal: boolean
  ) => {
    const langs = updateTurnLangs(turn);
    return evaluateLiveOutputGate({
      outputText: turn.outputText,
      sourceText: turn.inputText || turn.provisionalInputText,
      targetLang: langs.targetLang,
      sourceLang: langs.sourceLang,
      partnerLang: params.partnerLang,
      isFinal,
      knownTerms: knownTerms(),
      recentContext: params.recentContext,
    });
  };

  const emitGuardrailReject = (
    turn: NativeTurn,
    verdict: { reason?: string; detail?: string }
  ) => {
    const langs = updateTurnLangs(turn);
    options.onGuardrailEvent?.({
      turnId: turn.id,
      targetLang: langs.targetLang,
      reason: verdict.reason ?? 'meta_commentary',
      ...(verdict.detail ? { detail: verdict.detail } : {}),
      action: 'rejected',
      atMs: Date.now(),
    });
  };

  const flushBufferedTranscripts = (turn: NativeTurn) => {
    if (turn.bufferedTranscriptChunks.length === 0) return;
    const langs = updateTurnLangs(turn);
    turn.openingBufferOpen = false;
    const chunks = turn.bufferedTranscriptChunks.splice(0);
    for (const chunk of chunks) {
      if (isInactive() || turn.completed || turn.guardrailRejected) break;
      options.onOutputTranscript(chunk, turn.id, langs);
    }
  };

  const clearInputOnlyTimer = (turn: NativeTurn) => {
    if (turn.inputOnlyTimer) {
      clearTimeout(turn.inputOnlyTimer);
      turn.inputOnlyTimer = null;
    }
  };

  const completeTurn = (turn: NativeTurn, empty: boolean) => {
    if (turn.completed || isInactive()) return;
    turn.completed = true;
    clearPendingAudio(turn);
    clearTurnTimers(turn);
    if (currentTurn === turn) currentTurn = null;
    const langs = updateTurnLangs(turn);
    options.onTurnComplete(empty, turn.id, {
      sourceLang: langs.sourceLang,
      targetLang: langs.targetLang,
    });
    completedTurnsSinceRotate += 1;
    maybeRotateNativeSessionOnIdle();
  };

  const finalizeTurn = (turn: NativeTurn, emptyDefault: boolean) => {
    if (turn.completed || isInactive()) return;
    let empty = emptyDefault || turn.guardrailRejected;
    if (
      !turn.guardrailRejected &&
      !suppressOutputUntilTurnComplete &&
      turn.outputText.trim()
    ) {
      const verdict = validateTurnOutput(turn, true);
      if (!verdict.ok) {
        turn.guardrailRejected = true;
        emitGuardrailReject(turn, verdict);
        clearPendingAudio(turn);
        turn.bufferedTranscriptChunks = [];
        empty = true;
      } else {
        turn.outputValidated = true;
        if (turn.openingBufferOpen) flushBufferedTranscripts(turn);
        flushPendingAudio(turn);
        empty = false;
      }
    }
    if (turn.guardrailRejected) {
      clearPendingAudio(turn);
      turn.bufferedTranscriptChunks = [];
      empty = true;
    }
    if (empty && !turn.outputValidated) {
      // Never emit audio whose matching transcript was never validated.
      clearPendingAudio(turn);
    }
    completeTurn(turn, empty);
  };

  const rejectTurn = (
    turn: NativeTurn,
    verdict: { reason?: string; detail?: string }
  ) => {
    if (turn.completed || turn.guardrailRejected) return;
    turn.guardrailRejected = true;
    turn.cancelled = true;
    turn.bufferedTranscriptChunks = [];
    clearPendingAudio(turn);
    emitGuardrailReject(turn, verdict);
    suppressOutputUntilTurnComplete = true;
    completeTurn(turn, true);
  };

  const scheduleFallbackCompletion = (turn: NativeTurn, delayMs: number) => {
    if (turn.completed || isInactive()) return;
    if (turn.completionTimer) clearTimeout(turn.completionTimer);
    turn.completionTimer = setTimeout(() => {
      turn.completionTimer = null;
      if (isInactive() || turn.completed) return;
      finalizeTurn(
        turn,
        !turn.hasModelActivity && !turn.hasAudio && !turn.outputText
      );
    }, delayMs);
    turn.completionTimer.unref?.();
  };

  const armInputOnlySettle = (turn: NativeTurn) => {
    if (turn.completed || turn.hasModelActivity) return;
    clearInputOnlyTimer(turn);
    turn.inputOnlyTimer = setTimeout(() => {
      turn.inputOnlyTimer = null;
      if (isInactive() || turn.completed || turn.hasModelActivity) return;
      completeTurn(turn, true);
    }, GEMINI_LIVE_NATIVE_INPUT_ONLY_SETTLE_MS);
    turn.inputOnlyTimer.unref?.();
  };

  const ensureTurnForInput = (): NativeTurn => {
    if (currentTurn && (currentTurn.completed || currentTurn.cancelled)) {
      completeTurn(currentTurn, Boolean(currentTurn.guardrailRejected));
    }
    return currentTurn && !currentTurn.completed ? currentTurn : createTurn();
  };

  const ensureTurn = (): NativeTurn =>
    currentTurn && !currentTurn.completed ? currentTurn : createTurn();

  const markModelActivity = (turn: NativeTurn) => {
    turn.hasModelActivity = true;
    clearInputOnlyTimer(turn);
  };

  const emitAudioChunk = (
    turn: NativeTurn,
    data: string,
    targetLang: LanguageCode
  ) => {
    if (
      isInactive() ||
      turn.completed ||
      turn.cancelled ||
      turn.guardrailRejected ||
      !turn.outputValidated ||
      outputMuted ||
      !data
    ) {
      return;
    }
    options.onAudioChunk(data, turn.id, targetLang);
    turn.hasAudio = true;
    options.onTurnProgress?.(turn.id);
  };

  const flushPendingAudio = (turn: NativeTurn) => {
    if (
      !turn.outputValidated ||
      turn.guardrailRejected ||
      turn.cancelled ||
      turn.completed ||
      turn.pendingAudio.length === 0
    ) {
      return;
    }
    if (turn.audioTargetTimer) {
      clearTimeout(turn.audioTargetTimer);
      turn.audioTargetTimer = null;
    }
    const langs = updateTurnLangs(turn);
    const queued = turn.pendingAudio.splice(0);
    turn.pendingAudioBytes = 0;
    for (const chunk of queued) {
      if (
        !turn.outputValidated ||
        turn.guardrailRejected ||
        turn.cancelled ||
        turn.completed
      ) {
        break;
      }
      emitAudioChunk(turn, chunk, langs.targetLang);
    }
  };

  const enqueueOrEmitAudio = (turn: NativeTurn, data: string) => {
    if (
      isInactive() ||
      turn.completed ||
      turn.cancelled ||
      turn.guardrailRejected ||
      outputMuted ||
      !data
    ) {
      return;
    }
    markModelActivity(turn);
    if (turn.outputValidated) {
      const langs = updateTurnLangs(turn);
      emitAudioChunk(turn, data, langs.targetLang);
      return;
    }
    // Audio-first: hold until the matching output transcript validates, bounded
    // by time and decoded bytes; drop rather than speak unvalidated audio.
    turn.pendingAudio.push(data);
    turn.pendingAudioBytes += decodedBase64ByteLength(data);
    while (
      turn.pendingAudio.length > MAX_NATIVE_HELD_AUDIO_CHUNKS ||
      turn.pendingAudioBytes > MAX_PENDING_BASE64_AUDIO_BYTES
    ) {
      const removed = turn.pendingAudio.shift();
      if (removed === undefined) {
        turn.pendingAudioBytes = 0;
        break;
      }
      turn.pendingAudioBytes = Math.max(
        0,
        turn.pendingAudioBytes - decodedBase64ByteLength(removed)
      );
    }
    if (!turn.audioTargetTimer) {
      turn.audioTargetTimer = setTimeout(() => {
        turn.audioTargetTimer = null;
        if (turn.outputValidated) {
          flushPendingAudio(turn);
        } else {
          // Budget expired with no validated transcript: prefer dropping audio.
          turn.pendingAudio.length = 0;
          turn.pendingAudioBytes = 0;
        }
      }, LIVE_AUDIO_HOLD_BUDGET_MS);
      turn.audioTargetTimer.unref?.();
    }
  };

  const handleInterimInput = (text: string) => {
    suppressOutputUntilTurnComplete = false;
    const turn = ensureTurnForInput();
    turn.provisionalInputText = text;
    clearInputOnlyTimer(turn);
    updateTurnLangs(turn);
    flushPendingAudio(turn);
    options.onInputTranscript(text, turn.id, {
      ...updateTurnLangs(turn),
      provisional: true,
    });
  };

  const handleFinalInput = (text: string) => {
    if (!text) return;
    suppressOutputUntilTurnComplete = false;
    const turn = ensureTurnForInput();
    if (turn.provisionalInputText) {
      options.onInputTranscript('', turn.id, {
        ...updateTurnLangs(turn),
        provisional: true,
      });
      turn.provisionalInputText = '';
    }
    turn.inputText += text;
    const langs = updateTurnLangs(turn);
    flushPendingAudio(turn);
    options.onInputTranscript(text, turn.id, {
      ...langs,
      echoFiltered: true,
    });
    if (!turn.hasModelActivity) armInputOnlySettle(turn);
  };

  const handleOutputText = (text: string) => {
    if (!text || suppressOutputUntilTurnComplete || isInactive()) return;
    const turn = ensureTurn();
    if (turn.guardrailRejected || turn.completed || turn.cancelled) return;
    markModelActivity(turn);
    turn.outputText += text;
    const verdict = validateTurnOutput(turn, false);
    if (!verdict.ok) {
      rejectTurn(turn, verdict);
      return;
    }
    turn.outputValidated = true;
    const langs = updateTurnLangs(turn);
    if (turn.openingBufferOpen) {
      turn.bufferedTranscriptChunks.push(text);
      if (
        shouldReleaseLiveOutputBuffer({
          outputText: turn.outputText,
          sourceText: turn.inputText || turn.provisionalInputText,
          targetLang: langs.targetLang,
          sourceLang: langs.sourceLang,
          partnerLang: params.partnerLang,
          knownTerms: knownTerms(),
          recentContext: params.recentContext,
        })
      ) {
        flushBufferedTranscripts(turn);
      }
    } else {
      options.onOutputTranscript(text, turn.id, langs);
    }
    flushPendingAudio(turn);
    scheduleFallbackCompletion(turn, GEMINI_LIVE_NATIVE_OUTPUT_FALLBACK_MS);
  };

  const handleOutputAudio = (data: string) => {
    if (
      !data ||
      suppressOutputUntilTurnComplete ||
      isInactive() ||
      outputMuted
    ) {
      return;
    }
    const turn = ensureTurn();
    if (turn.guardrailRejected || turn.completed || turn.cancelled) return;
    markModelActivity(turn);
    enqueueOrEmitAudio(turn, data);
    scheduleFallbackCompletion(turn, GEMINI_LIVE_NATIVE_OUTPUT_FALLBACK_MS);
  };

  const cancelOutputTurn = (turnId?: number) => {
    const target =
      turnId !== undefined
        ? currentTurn && currentTurn.id === turnId
          ? currentTurn
          : null
        : currentTurn;
    if (!target) return;
    target.cancelled = true;
    clearPendingAudio(target);
  };

  const handleServerMessage = (message: LiveServerMessage) => {
    if (isInactive()) return;
    const goAwayMessage = message as LiveServerMessage & {
      goAway?: unknown;
    };
    if (goAwayMessage.goAway) {
      // Server requested graceful restart: rotate the upstream native session
      // in place so the client WebSocket and conversation continue seamlessly
      // instead of terminating the user's live session.
      void rotateNativeSession('go_away');
      return;
    }
    const content = message.serverContent;
    if (!content) return;

    if (content.interrupted) {
      if (currentTurn) {
        currentTurn.cancelled = true;
        clearPendingAudio(currentTurn);
        scheduleFallbackCompletion(
          currentTurn,
          GEMINI_LIVE_NATIVE_INTERRUPTED_SETTLE_MS
        );
      }
      return;
    }

    if (content.interimInputTranscription) {
      const text = content.interimInputTranscription.text;
      if (typeof text === 'string') handleInterimInput(text);
    }
    if (content.inputTranscription) {
      const text = content.inputTranscription.text;
      if (typeof text === 'string' && text.length > 0) handleFinalInput(text);
    }
    if (content.outputTranscription) {
      const text = content.outputTranscription.text;
      if (typeof text === 'string' && text.length > 0) handleOutputText(text);
    }
    for (const part of content.modelTurn?.parts ?? []) {
      const data = part.inlineData?.data;
      if (typeof data === 'string' && data.length > 0) {
        handleOutputAudio(data);
      }
    }

    if (content.turnComplete) {
      if (currentTurn && !currentTurn.completed) {
        finalizeTurn(
          currentTurn,
          !currentTurn.hasModelActivity && !currentTurn.outputText
        );
      }
      suppressOutputUntilTurnComplete = false;
      manualActivityOpen = false;
    }
  };

  const openNativeSession = async (): Promise<GeminiLiveNativeSessionLike> => {
    const generation = ++activeSessionGeneration;
    return await openSessionFn({
      model: GEMINI_LIVE_NATIVE_S2S_API_MODEL,
      config,
      callbacks: {
        onmessage: (message) => {
          if (closed || isAborted() || generation !== activeSessionGeneration) return;
          handleServerMessage(message);
        },
        onerror: (err) => {
          if (closed || isAborted() || generation !== activeSessionGeneration) return;
          const message =
            err instanceof Error
              ? err.message
              : typeof (err as { message?: unknown } | undefined)?.message ===
                'string'
              ? String((err as { message?: unknown }).message)
              : 'Gemini Live 1 Full runtime error.';
          options.onRuntimeError(message);
        },
        onclose: (ev) => {
          if (closed || generation !== activeSessionGeneration) return;
          closed = true;
          if (currentTurn) clearTurnTimers(currentTurn);
          currentTurn = null;
          session = null;
          options.onRuntimeClose(
            ev?.code ?? 1006,
            ev?.reason ?? 'Gemini Live 1 Full closed.'
          );
        },
      },
    });
  };

  const clearIdleRotationTimer = () => {
    if (idleRotationTimer) {
      clearTimeout(idleRotationTimer);
      idleRotationTimer = null;
    }
  };

  const scheduleIdleRotationCheck = () => {
    clearIdleRotationTimer();
    const remainingMs = Math.max(
      0,
      GEMINI_LIVE_NATIVE_IDLE_ROTATION_AGE_MS - (Date.now() - sessionOpenedAt)
    );
    idleRotationTimer = setTimeout(() => {
      idleRotationTimer = null;
      maybeRotateNativeSessionOnIdle();
    }, remainingMs);
    idleRotationTimer.unref?.();
  };

  const rotateNativeSession = async (
    reason: 'idle' | 'go_away' | 'config'
  ): Promise<void> => {
    if (closed || isAborted() || sessionRotationInFlight) return;
    if (!session) return;
    if (
      (reason === 'idle' || reason === 'config') &&
      (currentTurn !== null || isPlaybackActive)
    ) {
      if (reason === 'config') pendingConfigRotate = true;
      return;
    }
    sessionRotationInFlight = true;
    const previousSession = session;
    const previousGeneration = activeSessionGeneration;
    try {
      if (reason === 'go_away' && currentTurn && !currentTurn.completed) {
        // Settle any active turn before swapping upstream sockets so the
        // client never hangs waiting for a turnComplete from the old socket.
        finalizeTurn(
          currentTurn,
          !currentTurn.hasModelActivity && !currentTurn.outputText
        );
      }
      const nextSession = await openNativeSession();
      if (closed || isAborted()) {
        closeQuietly(nextSession);
        return;
      }
      session = nextSession;
      sessionOpenedAt = Date.now();
      completedTurnsSinceRotate = 0;
      pendingConfigRotate = false;
      manualActivityOpen = false;
      suppressOutputUntilTurnComplete = false;
      if (previousSession && previousSession !== nextSession) {
        closeQuietly(previousSession);
      }
      scheduleIdleRotationCheck();
    } catch (err) {
      activeSessionGeneration = previousGeneration;
      if (!closed && !isAborted()) {
        options.onHealthEvent?.({
          code: 'model_fallback',
          severity: 'warn',
          message:
            reason === 'go_away'
              ? 'Live session rotation after GoAway failed — keeping current session.'
              : 'Live session rotation failed — keeping current session.',
          detail: err instanceof Error ? err.message : String(err),
        });
        scheduleIdleRotationCheck();
      }
    } finally {
      sessionRotationInFlight = false;
    }
  };

  const maybeRotateNativeSessionOnIdle = () => {
    if (closed || isAborted() || sessionRotationInFlight) return;
    if (currentTurn !== null || isPlaybackActive) return;
    const shouldRotate =
      pendingConfigRotate ||
      completedTurnsSinceRotate >= GEMINI_LIVE_NATIVE_IDLE_ROTATION_MAX_TURNS ||
      Date.now() - sessionOpenedAt >= GEMINI_LIVE_NATIVE_IDLE_ROTATION_AGE_MS;
    if (!shouldRotate) return;
    void rotateNativeSession(pendingConfigRotate ? 'config' : 'idle');
  };

  const initialSession = await openNativeSession();
  if (closed || isAborted()) {
    closeQuietly(initialSession);
    throw new Error('Client disconnected during Gemini Live 1 Full setup.');
  }
  session = initialSession;
  sessionOpenedAt = Date.now();
  scheduleIdleRotationCheck();

  const finishManualActivityIfOpen = () => {
    if (!session || !manualActivityOpen) return;
    try {
      session.sendRealtimeInput({ activityEnd: {} });
    } catch {
      // ignore send race
    }
    manualActivityOpen = false;
  };

  return {
    model: GEMINI_LIVE_NATIVE_FULL_MODEL_ID,
    sendAudioBase64: (base64Pcm: string) => {
      if (closed || isAborted() || !session || !base64Pcm) return;
      const data = resamplePcm16Base64ForDuplex(base64Pcm, inputSampleRate);
      if (!data) return;
      if (hasAudiblePcm16Base64(data)) {
        suppressOutputUntilTurnComplete = false;
      }
      try {
        if (params.turnMode === 'manual' && !manualActivityOpen) {
          session.sendRealtimeInput({ activityStart: {} });
          manualActivityOpen = true;
        }
        session.sendRealtimeInput({
          audio: { data, mimeType: GEMINI_LIVE_NATIVE_INPUT_MIME_TYPE },
        });
      } catch {
        // ignore send race
      }
    },
    onActivityEnd: () => {
      finishManualActivityIfOpen();
    },
    onAudioStreamEnd: () => {
      finishManualActivityIfOpen();
    },
    onToneUpdate: (nextTone: ToneRegister) => {
      if (nextTone !== currentTone) {
        currentTone = nextTone;
        pendingRestartKeys.add('tone');
      }
      return restartAck();
    },
    onGenderUpdate: (
      nextEnGender: SpeakerGender,
      nextThGender: SpeakerGender
    ) => {
      if (nextEnGender !== currentEnGender || nextThGender !== currentThGender) {
        currentEnGender = nextEnGender;
        currentThGender = nextThGender;
        pendingRestartKeys.add('gender');
      }
      return restartAck();
    },
    onVoiceOutputUpdate: (muted: boolean) => {
      outputMuted = Boolean(muted);
      if (outputMuted && currentTurn) clearPendingAudio(currentTurn);
    },
    onContextSeed: (turns: ContextMessage[]) => {
      if (closed || isAborted()) return;
      params.recentContext = Array.isArray(turns) ? [...turns] : [];
    },
    onCancelPlayback: (turnId?: number) => {
      if (closed) return;
      cancelOutputTurn(turnId);
    },
    onPlaybackState: (event: ClientPlaybackStateEvent) => {
      if (event.state === 'started') {
        isPlaybackActive = true;
      } else if (event.state === 'ended') {
        isPlaybackActive = false;
        maybeRotateNativeSessionOnIdle();
      }
    },
    onPlaybackProgress: (_event: LivePlaybackProgressEvent) => {
      // Optional progress tracking is not emitted by this bridge.
    },
    updatePartnerProfile: (_profile: PartnerProfile | null) => {
      pendingRestartKeys.add('partnerProfile');
      return restartAck();
    },
    updateMemory: (update: SanitizedMemoryUpdate) => {
      pendingRestartKeys.add('memory');
      if (!closed && !isAborted()) {
        let instructionChanged = false;
        if (
          update.speakerMemory !== undefined &&
          JSON.stringify(update.speakerMemory) !==
            JSON.stringify(params.speakerMemory)
        ) {
          params.speakerMemory = update.speakerMemory;
          instructionChanged = true;
        }
        if (
          update.sessionGlossary !== undefined &&
          update.sessionGlossary !== params.sessionGlossary
        ) {
          params.sessionGlossary = update.sessionGlossary;
          instructionChanged = true;
        }
        if (
          update.scenePreset !== undefined &&
          update.scenePreset !== params.scenePreset
        ) {
          params.scenePreset = update.scenePreset;
          instructionChanged = true;
        }
        if (
          update.pausePacing !== undefined &&
          update.pausePacing !== params.pausePacing
        ) {
          params.pausePacing = update.pausePacing;
        }
        if (
          typeof update.simultaneousSpeech === 'boolean' &&
          update.simultaneousSpeech !== params.simultaneousSpeech
        ) {
          params.simultaneousSpeech = update.simultaneousSpeech;
        }
        if (instructionChanged) {
          currentInstruction = buildNativeInstruction();
          config = buildNativeConfig(currentInstruction);
          if (
            currentTurn === null &&
            !isPlaybackActive &&
            !sessionRotationInFlight
          ) {
            pendingConfigRotate = false;
            void rotateNativeSession('config');
          } else {
            pendingConfigRotate = true;
          }
        }
      }
      return restartAck();
    },
    updateAmbient: (_update: SanitizedAmbientUpdate) => {
      // Model handles noise internally.
    },
    updateGatheringSpeaker: (_update: SanitizedGatheringSpeakerUpdate) => {
      // Gathering is not supported by this model.
    },
    updateDevConfig: (overrides) => {
      const pending = Object.keys(overrides).filter(
        (key) =>
          overrides[key as keyof typeof overrides] !==
          initialDevConfig[key as keyof typeof initialDevConfig]
      );
      for (const key of pending) pendingRestartKeys.add(key);
      return restartAck();
    },
    getAppliedDevConfig: () => ({}),
    getSttRegion: () => null,
    close: () => {
      if (closed) return;
      closed = true;
      clearIdleRotationTimer();
      if (currentTurn) {
        clearTurnTimers(currentTurn);
        clearPendingAudio(currentTurn);
        currentTurn = null;
      }
      const active = session;
      session = null;
      closeQuietly(active);
    },
  };
}
