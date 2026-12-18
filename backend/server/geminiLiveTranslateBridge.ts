import { GoogleGenAI, Modality, type LiveConnectConfig } from '@google/genai';
import type { LanguageCode, ToneRegister } from '../src/types/translator.ts';
import {
  DEFAULT_GEMINI_LIVE_TRANSLATE_MODEL,
  GEMINI_LIVE_TRANSLATE_CONNECT_TIMEOUT_SEC,
  GEMINI_LIVE_TRANSLATE_IDLE_TEARDOWN_MS,
  GEMINI_LIVE_TRANSLATE_INPUT_SAMPLE_RATE,
  GEMINI_LIVE_TRANSLATE_MAX_SESSION_MS,
  buildGeminiLiveTranslateConfig,
  buildGeminiLiveTranslateInstruction,
  geminiLiveTranslateBackoffMs,
  resolveGeminiLiveTranslateModel,
} from '../src/utils/geminiLiveTranslateLogic.ts';
import { resamplePcm16Base64ForDuplex } from '../src/utils/geminiLiveDuplexLogic.ts';
import { detectPrimaryLanguage } from '../src/utils/liveTranscriptLogic.ts';
import { evaluateTranslationGuardrail } from '../src/utils/translationGuardrail.ts';
import type {
  ConnectUnifiedLiveBridgeOptions,
  LiveTurnLanguagePair,
  SonioxLiveBridgeController,
} from './liveBridgeTypes.ts';

export interface GeminiLiveTranslateSessionLike {
  sendRealtimeInput(params: {
    audio?: { data: string; mimeType: string };
    audioStreamEnd?: boolean;
  }): void;
  close(): void;
}

export interface OpenGeminiLiveTranslateSessionParams {
  apiKey: string;
  model: string;
  config: Record<string, unknown>;
  callbacks: {
    onopen?: () => void;
    onmessage: (message: unknown) => void;
    onerror?: (err: unknown) => void;
    onclose?: (ev: unknown) => void;
  };
}

export type OpenGeminiLiveTranslateSessionFn = (
  params: OpenGeminiLiveTranslateSessionParams
) => Promise<GeminiLiveTranslateSessionLike>;

export interface GeminiLiveTranslateBridgeOptions
  extends ConnectUnifiedLiveBridgeOptions {
  geminiApiKey?: string;
  /** Optional deterministic test seam. */
  openLiveTranslateSession?: OpenGeminiLiveTranslateSessionFn;
}

interface TranslateSlot {
  targetLang: LanguageCode;
  sourceLang: LanguageCode;
  session: GeminiLiveTranslateSessionLike | null;
  openPending: boolean;
  closedForRebind: boolean;
  generation: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  rotateTimer: ReturnType<typeof setTimeout> | null;
  currentTurnId: number | null;
  currentOutputText: string;
  emittedAudio: boolean;
  guardrailRejected: boolean;
  reconnectAttempt: number;
  active: boolean;
  pendingAudioBase64: string[];
}

const LIVE_TRANSLATE_INPUT_MIME = 'audio/pcm;rate=16000';

async function defaultOpenLiveTranslateSession(
  params: OpenGeminiLiveTranslateSessionParams
): Promise<GeminiLiveTranslateSessionLike> {
  const client = new GoogleGenAI({ apiKey: params.apiKey });
  let settled = false;
  let session: GeminiLiveTranslateSessionLike | null = null;
  return await new Promise<GeminiLiveTranslateSessionLike>((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        session?.close();
      } catch {
        // ignore
      }
      reject(
        new Error(
          `Gemini Live Translate (${params.model}) setup timed out after ${GEMINI_LIVE_TRANSLATE_CONNECT_TIMEOUT_SEC}s.`
        )
      );
    }, GEMINI_LIVE_TRANSLATE_CONNECT_TIMEOUT_SEC * 1000);

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try {
        session?.close();
      } catch {
        // ignore
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const config = {
      ...params.config,
      responseModalities: [Modality.AUDIO],
    } as unknown as LiveConnectConfig;

    client.live
      .connect({
        model: params.model,
        config,
        callbacks: {
          onopen: () => {
            params.callbacks.onopen?.();
          },
          onmessage: (msg) => {
            if (!settled) {
              if (msg.setupComplete) {
                settled = true;
                clearTimeout(timeout);
                resolve(session as GeminiLiveTranslateSessionLike);
              }
              return;
            }
            params.callbacks.onmessage(msg);
          },
          onerror: (err) => {
            if (!settled) {
              fail(new Error(err?.message || 'Gemini Live Translate error.'));
              return;
            }
            params.callbacks.onerror?.(err);
          },
          onclose: (ev) => {
            if (!settled) {
              fail(
                new Error(
                  `Gemini Live Translate closed during setup (code=${ev?.code ?? 'unknown'}).`
                )
              );
              return;
            }
            params.callbacks.onclose?.(ev);
          },
        },
      })
      .then((liveSession) => {
        const opened = liveSession as unknown as GeminiLiveTranslateSessionLike;
        session = opened;
        if (settled) {
          try {
            opened.close();
          } catch {
            // ignore
          }
          return;
        }
        // Some emulators/tests resolve without a setupComplete callback; resolve shortly after.
        setTimeout(() => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          resolve(opened);
        }, 25);
      })
      .catch((err) => fail(err));
  });
}

/**
 * Dedicated Gemini Live Translate S2S bridge (`gemini_live_translate`).
 * Runs two direction-locked sessions for Auto Live (en->th and th->en) because
 * `targetLanguageCode` is setup-only, with clean no-resume reconnect, GoAway
 * pre-opening, 10s connect timeout, exponential backoff 0.2s..4.0s, and idle
 * teardown before Gemini's 120s inactivity disconnect.
 */
export async function connectGeminiLiveTranslateBridge(
  options: GeminiLiveTranslateBridgeOptions
): Promise<SonioxLiveBridgeController> {
  const { params, isAborted } = options;
  let closed = false;
  let lastAudioAt = Date.now();
  let nextTurnId = 1;
  let outputAudioMuted = Boolean(params.textOnly);
  const openSession =
    options.openLiveTranslateSession ?? defaultOpenLiveTranslateSession;
  const apiKey =
    options.geminiApiKey?.trim() ||
    process.env.GEMINI_API_KEY?.trim() ||
    '';
  const model =
    params.devConfig?.geminiLiveTranslateModel === 'gemini-4-live-translate'
      ? 'gemini-4-live-translate'
      : resolveGeminiLiveTranslateModel(
          process.env.KHUU_GEMINI_LIVE_TRANSLATE_MODEL
        );

  const resolveTargets = (): Array<{ target: LanguageCode; source: LanguageCode }> => {
    const nonThai: LanguageCode = params.partnerLang === 'et' ? 'et' : 'en';
    if (params.direction === 'en-to-th') {
      return [{ target: 'th', source: 'en' }];
    }
    if (params.direction === 'et-to-th') {
      return [{ target: 'th', source: 'et' }];
    }
    if (params.direction === 'th-to-en' || params.direction === 'th-to-et') {
      return [{ target: nonThai, source: 'th' }];
    }
    return [
      { target: 'th', source: nonThai },
      { target: nonThai, source: 'th' },
    ];
  };

  const slots: TranslateSlot[] = resolveTargets().map((entry) => ({
    targetLang: entry.target,
    sourceLang: entry.source,
    session: null,
    openPending: false,
    closedForRebind: false,
    generation: 0,
    idleTimer: null,
    rotateTimer: null,
    currentTurnId: null,
    currentOutputText: '',
    emittedAudio: false,
    guardrailRejected: false,
    reconnectAttempt: 0,
    active: true,
    pendingAudioBase64: [],
  }));
  const primarySlot = slots[0]!;

  const clearTimers = (slot: TranslateSlot) => {
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
    if (slot.rotateTimer) {
      clearTimeout(slot.rotateTimer);
      slot.rotateTimer = null;
    }
  };

  const closeSlot = (slot: TranslateSlot) => {
    slot.generation += 1;
    clearTimers(slot);
    const session = slot.session;
    slot.session = null;
    slot.openPending = false;
    slot.pendingAudioBase64.length = 0;
    if (session) {
      try {
        session.close();
      } catch {
        // ignore
      }
    }
  };

  const cleanupAll = () => {
    for (const slot of slots) {
      slot.active = false;
      closeSlot(slot);
    }
  };

  const ensureTurnId = (slot: TranslateSlot): number => {
    if (slot.currentTurnId === null) {
      slot.currentTurnId = nextTurnId++;
      slot.currentOutputText = '';
      slot.emittedAudio = false;
      slot.guardrailRejected = false;
    }
    return slot.currentTurnId;
  };

  const emitGuardrailReject = (
    turnId: number,
    targetLang: LanguageCode,
    reason: string,
    detail?: string
  ) => {
    options.onGuardrailEvent?.({
      turnId,
      targetLang,
      reason,
      detail,
      action: 'rejected',
      atMs: Date.now(),
    });
  };

  const handleSessionMessage = (
    slot: TranslateSlot,
    rawMessage: unknown
  ) => {
    if (closed || isAborted()) return;
    const message = rawMessage as {
      setupComplete?: unknown;
      goAway?: unknown;
      serverContent?: {
        inputTranscription?: { text?: string };
        outputTranscription?: { text?: string };
        modelTurn?: {
          parts?: Array<{ inlineData?: { data?: string } }>;
        };
        turnComplete?: boolean;
        interrupted?: boolean;
      };
    };
    if (message.goAway) {
      // Pre-open a fresh session cleanly; never use sessionResumption.
      void rebindSlot(slot, 'go_away');
      return;
    }
    const content = message.serverContent;
    if (!content) return;
    const langs: LiveTurnLanguagePair = {
      sourceLang:
        slot.targetLang === 'th'
          ? slot.sourceLang === 'et'
            ? 'et'
            : 'en'
          : 'th',
      targetLang: slot.targetLang,
    };

    if (content.inputTranscription?.text) {
      if (slot === primarySlot) {
        const text = content.inputTranscription.text;
        const sourceLang = detectPrimaryLanguage(text, params.partnerLang);
        const targetLang: LanguageCode =
          sourceLang === 'th' ? params.partnerLang : 'th';
        const turnId = ensureTurnId(slot);
        options.onInputTranscript(text, turnId, {
          sourceLang,
          targetLang,
        });
      }
    }

    if (content.outputTranscription?.text && !slot.guardrailRejected) {
      const text = content.outputTranscription.text;
      const turnId = ensureTurnId(slot);
      slot.currentOutputText += text;
      const verdict = evaluateTranslationGuardrail({
        sourceText: '',
        outputText: slot.currentOutputText,
        targetLang: slot.targetLang,
      });
      if (!verdict.ok) {
        slot.guardrailRejected = true;
        emitGuardrailReject(
          turnId,
          slot.targetLang,
          verdict.reason ?? 'meta_commentary',
          verdict.detail
        );
      } else {
        options.onOutputTranscript(text, turnId, langs);
      }
    }

    if (!slot.guardrailRejected && !outputAudioMuted) {
      const parts = content.modelTurn?.parts ?? [];
      for (const part of parts) {
        const data = part?.inlineData?.data;
        if (typeof data === 'string' && data.length > 0) {
          const turnId = ensureTurnId(slot);
          slot.emittedAudio = true;
          options.onAudioChunk(data, turnId, slot.targetLang);
        }
      }
    }

    if (content.interrupted) {
      const turnId = slot.currentTurnId;
      if (turnId !== null) {
        options.onBargeIn?.({
          turnId,
          sourceLang: langs.sourceLang,
          text: slot.guardrailRejected ? '' : slot.currentOutputText,
        });
      }
    }

    if (content.turnComplete) {
      const hadTurn = slot.currentTurnId !== null;
      const turnId = slot.currentTurnId ?? nextTurnId++;
      const output = slot.currentOutputText;
      const hadAudio = slot.emittedAudio;
      const rejected = slot.guardrailRejected;
      slot.currentTurnId = null;
      slot.currentOutputText = '';
      slot.emittedAudio = false;
      slot.guardrailRejected = false;
      if (hadTurn) {
        options.onTurnComplete(rejected || (!output && !hadAudio), turnId, {
          sourceLang: langs.sourceLang,
          targetLang: langs.targetLang,
        });
      }
    }
  };

  const scheduleIdleTeardown = (slot: TranslateSlot) => {
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    slot.idleTimer = setTimeout(() => {
      if (closed || isAborted() || !slot.active) return;
      if (Date.now() - lastAudioAt >= GEMINI_LIVE_TRANSLATE_IDLE_TEARDOWN_MS) {
        // Graceful teardown before the 120s inactivity disconnect.
        closeSlot(slot);
      } else {
        scheduleIdleTeardown(slot);
      }
    }, GEMINI_LIVE_TRANSLATE_IDLE_TEARDOWN_MS);
    slot.idleTimer.unref?.();
  };

  const completeActiveTurnForRebind = (slot: TranslateSlot) => {
    if (slot.currentTurnId === null) return;
    const turnId = slot.currentTurnId;
    const output = slot.currentOutputText;
    const hadAudio = slot.emittedAudio;
    const rejected = slot.guardrailRejected;
    slot.currentTurnId = null;
    slot.currentOutputText = '';
    slot.emittedAudio = false;
    slot.guardrailRejected = false;
    options.onTurnComplete(rejected || (!output && !hadAudio), turnId, {
      sourceLang: slot.targetLang === 'th' ? slot.sourceLang : 'th',
      targetLang: slot.targetLang,
    });
  };

  const rebindSlot = async (
    slot: TranslateSlot,
    reason: 'initial' | 'go_away' | 'rotate' | 'reconnect' | 'idle'
  ): Promise<void> => {
    if (closed || isAborted() || !slot.active) return;
    if (slot.openPending) return;
    if (reason === 'reconnect' && slot.reconnectAttempt >= 6) {
      if (slot.active) {
        slot.active = false;
        options.onRuntimeError?.(
          'Gemini Live Translate could not reconnect after repeated attempts.'
        );
      }
      return;
    }
    slot.openPending = true;
    const myGeneration = ++slot.generation;
    completeActiveTurnForRebind(slot);
    const previous = slot.session;
    try {
      if (reason === 'reconnect') {
        slot.reconnectAttempt += 1;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(
            resolve,
            geminiLiveTranslateBackoffMs(slot.reconnectAttempt)
          );
          timer.unref?.();
        });
        if (closed || isAborted() || !slot.active || slot.generation !== myGeneration) {
          if (slot.generation === myGeneration) slot.openPending = false;
          return;
        }
      }
      const instruction = buildGeminiLiveTranslateInstruction({
        targetLanguageCode: slot.targetLang,
        tone: params.tone,
        ...(params.partnerProfile
          ? {
              register: params.partnerProfile.register,
              politeParticle: params.partnerProfile.politeParticle,
              glossary: params.partnerProfile.customGlossary,
            }
          : {}),
      });
      const config = buildGeminiLiveTranslateConfig({
        targetLanguageCode: slot.targetLang,
        systemInstruction: instruction,
        model,
        voiceName: slot.targetLang === 'th' ? 'Kore' : 'Puck',
      });
      const session = await openSession({
        apiKey,
        model,
        config,
        callbacks: {
          onopen: () => {},
          onmessage: (msg) => {
            if (closed || isAborted() || slot.generation !== myGeneration) return;
            handleSessionMessage(slot, msg);
          },
          onerror: (err) => {
            if (closed || isAborted() || slot.generation !== myGeneration) return;
            options.onHealthEvent?.({
              code: 'model_fallback',
              severity: 'warn',
              message: 'Live Translate session error — reconnecting.',
              detail: err instanceof Error ? err.message : String(err),
            });
            const failed = slot.session;
            slot.session = null;
            try {
              failed?.close();
            } catch {
              // ignore
            }
            void rebindSlot(slot, 'reconnect');
          },
          onclose: () => {
            if (closed || isAborted() || slot.generation !== myGeneration) return;
            if (slot.session) {
              slot.session = null;
              void rebindSlot(slot, 'reconnect');
            }
          },
        },
      });
      if (
        closed ||
        isAborted() ||
        !slot.active ||
        slot.generation !== myGeneration
      ) {
        try {
          session.close();
        } catch {
          // ignore
        }
        if (slot.generation === myGeneration) slot.openPending = false;
        return;
      }
      slot.session = session;
      slot.openPending = false;
      slot.reconnectAttempt = 0;
      if (previous && previous !== session) {
        try {
          previous.close();
        } catch {
          // ignore
        }
      }
      const pendingAudio = slot.pendingAudioBase64.splice(0);
      if (pendingAudio.length > 0) {
        for (const data of pendingAudio) {
          if (closed || isAborted() || slot.session !== session) break;
          try {
            session.sendRealtimeInput({
              audio: { data, mimeType: LIVE_TRANSLATE_INPUT_MIME },
            });
          } catch {
            break;
          }
        }
      }
      scheduleIdleTeardown(slot);
      if (slot.rotateTimer) clearTimeout(slot.rotateTimer);
      slot.rotateTimer = setTimeout(() => {
        if (!closed && !isAborted() && slot.active) {
          void rebindSlot(slot, 'rotate');
        }
      }, GEMINI_LIVE_TRANSLATE_MAX_SESSION_MS);
      slot.rotateTimer.unref?.();
    } catch (err) {
      if (slot.generation === myGeneration) slot.openPending = false;
      if (closed || isAborted() || !slot.active || slot.generation !== myGeneration) {
        return;
      }
      if (previous) {
        try {
          previous.close();
        } catch {
          // ignore
        }
      }
      slot.session = null;
      options.onHealthEvent?.({
        code: 'model_fallback',
        severity: 'warn',
        message: 'Live Translate reconnect failed — retrying.',
        detail: err instanceof Error ? err.message : String(err),
      });
      if (slot.reconnectAttempt < 6) {
        void rebindSlot(slot, 'reconnect');
      } else {
        slot.active = false;
        options.onRuntimeError?.(
          'Gemini Live Translate could not reconnect after repeated attempts.'
        );
      }
    }
  };

  // Initial connect for all directional slots; fail startup if none connect.
  for (const slot of slots) {
    await rebindSlot(slot, 'initial');
  }
  if (slots.every((slot) => slot.session === null)) {
    cleanupAll();
    throw new Error('Gemini Live Translate session setup failed.');
  }

  return {
    get model() {
      return model;
    },
    sendAudioBase64: (base64Pcm16k: string) => {
      if (closed || isAborted() || !base64Pcm16k) return;
      lastAudioAt = Date.now();
      const data = resamplePcm16Base64ForDuplex(
        base64Pcm16k,
        params.inputSampleRate === 8000 ? 8000 : 16000
      );
      if (!data) return;
      for (const slot of slots) {
        if (!slot.active) continue;
        if (!slot.session || slot.openPending) {
          slot.pendingAudioBase64.push(data);
          if (slot.pendingAudioBase64.length > 250) {
            slot.pendingAudioBase64.shift();
          }
          if (!slot.openPending) void rebindSlot(slot, 'reconnect');
          continue;
        }
        try {
          slot.session.sendRealtimeInput({
            audio: { data, mimeType: LIVE_TRANSLATE_INPUT_MIME },
          });
          scheduleIdleTeardown(slot);
        } catch {
          const failed = slot.session;
          slot.session = null;
          try {
            failed?.close();
          } catch {
            // ignore
          }
          void rebindSlot(slot, 'reconnect');
        }
      }
    },
    onActivityEnd: () => {
      if (closed || isAborted()) return;
      for (const slot of slots) {
        if (!slot.session) continue;
        try {
          slot.session.sendRealtimeInput({ audioStreamEnd: true });
        } catch {
          // ignore
        }
      }
    },
    onAudioStreamEnd: () => {
      if (closed || isAborted()) return;
      for (const slot of slots) {
        if (!slot.session) continue;
        try {
          slot.session.sendRealtimeInput({ audioStreamEnd: true });
        } catch {
          // ignore
        }
      }
    },
    onToneUpdate: (nextTone: ToneRegister) => {
      if (closed || isAborted() || params.tone === nextTone) return;
      params.tone = nextTone;
      for (const slot of slots) {
        void rebindSlot(slot, 'rotate');
      }
    },
    onGenderUpdate: () => {},
    onVoiceOutputUpdate: (muted: boolean) => {
      if (closed || isAborted()) return;
      outputAudioMuted = muted;
    },
    onContextSeed: () => {},
    onCancelPlayback: (turnId?: number) => {
      if (closed || isAborted()) return;
      for (const slot of slots) {
        if (
          slot.currentTurnId !== null &&
          (turnId === undefined || slot.currentTurnId === turnId)
        ) {
          options.onBargeIn?.({
            turnId: slot.currentTurnId,
            sourceLang: slot.targetLang === 'th' ? slot.sourceLang : 'th',
            text: slot.currentOutputText,
          });
          slot.currentTurnId = null;
          slot.currentOutputText = '';
          slot.emittedAudio = false;
          slot.guardrailRejected = false;
        }
      }
    },
    onPlaybackState: (event) => {
      if (closed || isAborted()) return;
      lastAudioAt = Date.now();
      if (event.state === 'ended') {
        const targetTurnId =
          typeof event.turnId === 'number' && event.turnId > 0
            ? event.turnId
            : undefined;
        for (const slot of slots) {
          if (
            slot.currentTurnId !== null &&
            (targetTurnId === undefined || slot.currentTurnId === targetTurnId)
          ) {
            const turnId = slot.currentTurnId;
            const output = slot.currentOutputText;
            const hadAudio = slot.emittedAudio;
            slot.currentTurnId = null;
            slot.currentOutputText = '';
            slot.emittedAudio = false;
            options.onTurnComplete(!output && !hadAudio, turnId, {
              sourceLang: slot.targetLang === 'th' ? slot.sourceLang : 'th',
              targetLang: slot.targetLang,
            });
          }
        }
      }
    },
    updatePartnerProfile: (profile) => {
      if (closed || isAborted()) return;
      // Setup-only systemInstruction: rotate sessions cleanly to apply changes.
      const nextProfile = profile ?? undefined;
      if (JSON.stringify(nextProfile) === JSON.stringify(params.partnerProfile)) return;
      params.partnerProfile = nextProfile;
      for (const slot of slots) {
        void rebindSlot(slot, 'rotate');
      }
    },
    updateMemory: () => {},
    updateAmbient: () => {},
    updateGatheringSpeaker: () => {},
    updateDevConfig: () => ({
      appliedDevConfig: {},
      pendingRestartKeys: [],
    }),
    getAppliedDevConfig: () => ({}),
    getSttRegion: () => null,
    close: () => {
      if (closed) return;
      closed = true;
      cleanupAll();
    },
  };
}

export const GEMINI_LIVE_TRANSLATE_DEFAULT_MODEL =
  DEFAULT_GEMINI_LIVE_TRANSLATE_MODEL;
export const GEMINI_LIVE_TRANSLATE_INPUT_SAMPLE_RATE_HZ =
  GEMINI_LIVE_TRANSLATE_INPUT_SAMPLE_RATE;
