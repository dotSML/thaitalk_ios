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
} from '../src/types/translator.ts';
import {
  buildGeminiLiveNativeS2SInstruction,
  GEMINI_LIVE_NATIVE_FULL_MODEL_ID,
  GEMINI_LIVE_NATIVE_S2S_API_MODEL,
  GEMINI_LIVE_NATIVE_S2S_VOICE,
  resolveGeminiLiveNativeLanguageCodes,
} from '../src/utils/geminiLiveNativeLogic.ts';
import {
  resamplePcm16Base64ForDuplex,
  resolveDuplexLanguagePair,
} from '../src/utils/geminiLiveDuplexLogic.ts';
import { LIVE_CONTEXT_WINDOW_COMPRESSION } from '../src/utils/liveProtocolLogic.ts';
import type {
  ClientPlaybackStateEvent,
  SanitizedAmbientUpdate,
  SanitizedGatheringSpeakerUpdate,
  SanitizedMemoryUpdate,
} from '../src/utils/liveProtocolLogic.ts';
import { getGeminiBetaClient } from './geminiClient.ts';
import type {
  ConnectUnifiedLiveBridgeOptions,
  LivePlaybackProgressEvent,
  LiveTurnLanguagePair,
  SonioxLiveBridgeController,
} from './liveBridgeTypes.ts';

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
const GEMINI_LIVE_NATIVE_AUDIO_TARGET_WAIT_MS = 250;
const GEMINI_LIVE_NATIVE_OUTPUT_FALLBACK_MS = 2000;
const GEMINI_LIVE_NATIVE_INPUT_ONLY_SETTLE_MS = 1500;
const GEMINI_LIVE_NATIVE_INTERRUPTED_SETTLE_MS = 500;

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
      try {
        session?.close();
      } catch {
        // ignore
      }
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
      try {
        session?.close();
      } catch {
        // ignore
      }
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
          try {
            liveSession.close();
          } catch {
            // ignore
          }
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
              if (settled) params.callbacks.onmessage(message);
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
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
  pendingAudio: string[];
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
  const instruction = buildGeminiLiveNativeS2SInstruction({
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
  const config = {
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
  } as LiveConnectConfig;

  let closed = false;
  let outputMuted = Boolean(params.textOnly);
  let nextTurnId = 1;
  let currentTurn: NativeTurn | null = null;
  let session: GeminiLiveNativeSessionLike | null = null;
  let manualActivityOpen = false;
  const initialDevConfig = { ...(params.devConfig ?? {}) };
  const pendingRestartKeys = new Set<string>();
  let currentTone: ToneRegister = params.tone;
  let currentEnGender: SpeakerGender = params.enSpeakerGender;
  let currentThGender: SpeakerGender = params.thSpeakerGender;

  const isInactive = () => closed || isAborted();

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

  const updateTurnLangs = (turn: NativeTurn): LiveTurnLanguagePair => {
    const langs = getTurnLangs(turn);
    turn.sourceLang = langs.sourceLang;
    turn.targetLang = langs.targetLang;
    return langs;
  };

  const createTurn = (): NativeTurn => {
    const turn: NativeTurn = {
      id: nextTurnId++,
      inputText: '',
      provisionalInputText: '',
      outputText: '',
      pendingAudio: [],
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

  const clearInputOnlyTimer = (turn: NativeTurn) => {
    if (turn.inputOnlyTimer) {
      clearTimeout(turn.inputOnlyTimer);
      turn.inputOnlyTimer = null;
    }
  };

  const scheduleFallbackCompletion = (turn: NativeTurn, delayMs: number) => {
    if (turn.completed || isInactive()) return;
    if (turn.completionTimer) clearTimeout(turn.completionTimer);
    turn.completionTimer = setTimeout(() => {
      turn.completionTimer = null;
      if (isInactive() || turn.completed) return;
      completeTurn(turn, !turn.hasModelActivity && !turn.hasAudio && !turn.outputText);
    }, delayMs);
    turn.completionTimer.unref?.();
  };

  const completeTurn = (turn: NativeTurn, empty: boolean) => {
    if (turn.completed || isInactive()) return;
    turn.completed = true;
    clearTurnTimers(turn);
    if (currentTurn === turn) currentTurn = null;
    const langs = updateTurnLangs(turn);
    options.onTurnComplete(empty, turn.id, {
      sourceLang: langs.sourceLang,
      targetLang: langs.targetLang,
    });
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
      completeTurn(currentTurn, false);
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
      outputMuted ||
      !data
    ) {
      return;
    }
    options.onAudioChunk(data, turn.id, targetLang);
    turn.hasAudio = true;
    options.onTurnProgress?.(turn.id);
  };

  const flushPendingAudio = (turn: NativeTurn, force = false) => {
    if (turn.pendingAudio.length === 0) return;
    const directionLocked =
      params.direction !== 'auto' ? params.direction : null;
    if (
      !force &&
      !directionLocked &&
      !turn.inputText &&
      !turn.provisionalInputText &&
      !turn.outputText
    ) {
      return;
    }
    const langs = updateTurnLangs(turn);
    const queued = turn.pendingAudio.splice(0);
    for (const chunk of queued) {
      emitAudioChunk(turn, chunk, langs.targetLang);
    }
  };

  const enqueueOrEmitAudio = (turn: NativeTurn, data: string) => {
    if (
      isInactive() ||
      turn.completed ||
      turn.cancelled ||
      outputMuted ||
      !data
    ) {
      return;
    }
    markModelActivity(turn);
    const hasTextHint = Boolean(
      turn.inputText || turn.provisionalInputText || turn.outputText
    );
    if (params.direction === 'auto' && !hasTextHint) {
      turn.pendingAudio.push(data);
      if (turn.pendingAudio.length > 32) turn.pendingAudio.shift();
      if (!turn.audioTargetTimer) {
        turn.audioTargetTimer = setTimeout(() => {
          turn.audioTargetTimer = null;
          flushPendingAudio(turn, true);
        }, GEMINI_LIVE_NATIVE_AUDIO_TARGET_WAIT_MS);
        turn.audioTargetTimer.unref?.();
      }
      return;
    }
    const langs = updateTurnLangs(turn);
    emitAudioChunk(turn, data, langs.targetLang);
  };

  const handleInterimInput = (text: string) => {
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
    if (!text) return;
    const turn = ensureTurn();
    markModelActivity(turn);
    turn.outputText += text;
    const langs = updateTurnLangs(turn);
    flushPendingAudio(turn);
    options.onOutputTranscript(text, turn.id, langs);
    scheduleFallbackCompletion(turn, GEMINI_LIVE_NATIVE_OUTPUT_FALLBACK_MS);
  };

  const handleOutputAudio = (data: string) => {
    if (!data) return;
    const turn = ensureTurn();
    markModelActivity(turn);
    turn.hasModelActivity = true;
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
    target.pendingAudio.length = 0;
    if (target.audioTargetTimer) {
      clearTimeout(target.audioTargetTimer);
      target.audioTargetTimer = null;
    }
  };

  const handleServerMessage = (message: LiveServerMessage) => {
    if (isInactive()) return;
    const content = message.serverContent;
    if (!content) return;

    if (content.interrupted) {
      if (currentTurn) {
        currentTurn.cancelled = true;
        currentTurn.pendingAudio.length = 0;
        if (currentTurn.audioTargetTimer) {
          clearTimeout(currentTurn.audioTargetTimer);
          currentTurn.audioTargetTimer = null;
        }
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
        const empty = !currentTurn.hasModelActivity && !currentTurn.outputText;
        completeTurn(currentTurn, empty);
      }
      manualActivityOpen = false;
    }
  };

  const initialSession = await openSessionFn({
    model: GEMINI_LIVE_NATIVE_S2S_API_MODEL,
    config,
    callbacks: {
      onmessage: (message) => handleServerMessage(message),
      onerror: (err) => {
        if (closed || isAborted()) return;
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
        if (closed) return;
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
  if (closed || isAborted()) {
    try {
      initialSession.close();
    } catch {
      // ignore
    }
    throw new Error('Client disconnected during Gemini Live 1 Full setup.');
  }
  session = initialSession;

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
      try {
        if (params.turnMode === 'manual' && !manualActivityOpen) {
          session.sendRealtimeInput({ activityStart: {} });
          manualActivityOpen = true;
        }
        session.sendRealtimeInput({
          audio: { data, mimeType: 'audio/pcm;rate=16000' },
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
      if (nextTone === currentTone) return;
      currentTone = nextTone;
      pendingRestartKeys.add('tone');
    },
    onGenderUpdate: (
      nextEnGender: SpeakerGender,
      nextThGender: SpeakerGender
    ) => {
      if (nextEnGender === currentEnGender && nextThGender === currentThGender) {
        return;
      }
      currentEnGender = nextEnGender;
      currentThGender = nextThGender;
      pendingRestartKeys.add('gender');
    },
    onVoiceOutputUpdate: (muted: boolean) => {
      outputMuted = Boolean(muted);
    },
    onContextSeed: (_turns: ContextMessage[]) => {
      // System instruction is setup-only for Bidi Live 1 sessions.
    },
    onCancelPlayback: (turnId?: number) => {
      if (closed) return;
      cancelOutputTurn(turnId);
    },
    onPlaybackState: (_event: ClientPlaybackStateEvent) => {
      // Playback state is client-managed.
    },
    onPlaybackProgress: (_event: LivePlaybackProgressEvent) => {
      // Optional progress tracking is not emitted by this bridge.
    },
    updatePartnerProfile: (_profile: PartnerProfile | null) => {
      pendingRestartKeys.add('partnerProfile');
    },
    updateMemory: (_update: SanitizedMemoryUpdate) => {
      pendingRestartKeys.add('memory');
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
      return {
        appliedDevConfig: {},
        pendingRestartKeys: Array.from(pendingRestartKeys),
      };
    },
    getAppliedDevConfig: () => ({}),
    getSttRegion: () => null,
    close: () => {
      if (closed) return;
      closed = true;
      if (currentTurn) {
        clearTurnTimers(currentTurn);
        currentTurn = null;
      }
      const active = session;
      session = null;
      try {
        active?.close();
      } catch {
        // ignore
      }
    },
  };
}
