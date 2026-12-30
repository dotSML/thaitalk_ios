import { GoogleGenAI, Modality, type LiveConnectConfig } from '@google/genai';
import type {
  ContextMessage,
  LanguageCode,
  PartnerLanguage,
  ToneRegister,
} from './shared/types/translator.ts';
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
  resolveGeminiLiveTranslateVoiceName,
} from './shared/utils/geminiLiveTranslateLogic.ts';
import { resamplePcm16Base64ForDuplex } from './shared/utils/geminiLiveDuplexLogic.ts';
import {
  cleanLiveTranscript,
  detectPrimaryLanguage,
  HARD_NON_SPEECH_PHANTOM_RE,
  isForeignOrNoiseHallucination,
} from './shared/utils/liveTranscriptLogic.ts';
import {
  evaluateLiveOutputGate,
  LIVE_AUDIO_HOLD_BUDGET_MS,
  MAX_PENDING_BASE64_AUDIO_BYTES,
  shouldReleaseLiveOutputBuffer,
  decodedBase64ByteLength,
} from './liveOutputGate.ts';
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
  /** Optional setup timeout override used by the default transport. */
  setupTimeoutMs?: number;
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
  /** Optional deterministic reconnect backoff override for tests. */
  reconnectBackoffMs?: (attempt: number) => number;
  /** Optional periodic session rotation interval override for tests. */
  rotateSessionMs?: number;
  /** Optional idle-teardown interval override for deterministic tests. */
  idleTeardownMs?: number;
  /** Optional per-slot initial startup connect timeout override for tests. */
  connectTimeoutMs?: number;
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
  currentInputText: string;
  openingBufferOpen: boolean;
  bufferedTranscriptChunks: string[];
  outputValidated: boolean;
  emittedAudio: boolean;
  guardrailRejected: boolean;
  foreignLanguageRejected: boolean;
  suppressedOutputUntilInput: boolean;
  pendingConfigRotate: boolean;
  heldAudioBase64: string[];
  heldAudioBytes: number;
  heldAudioTimer: ReturnType<typeof setTimeout> | null;
  reconnectAttempt: number;
  active: boolean;
  pendingAudioBase64: string[];
  pendingAudioBytes: number;
}

const LIVE_TRANSLATE_INPUT_MIME = 'audio/pcm;rate=16000';
const MAX_TRANSLATE_PENDING_AUDIO_CHUNKS = 250;
const MAX_TRANSLATE_HELD_AUDIO_CHUNKS = 64;
const GEMINI_LIVE_TRANSLATE_IDLE_AUDIO_PAUSE_MS = 15_000;
const GEMINI_LIVE_TRANSLATE_PERIODIC_ROTATE_MAX_DEFER_MS = 45_000;
const SILENCE_RMS_THRESHOLD = 0.005;
const GEMINI_LIVE_TRANSLATE_SETUP_COMPLETE_FALLBACK_MS = 25;
const GEMINI_LIVE_TRANSLATE_INITIAL_STARTUP_TIMEOUT_MS = 8_000;
const MAX_TRANSLATE_INPUT_TEXT_CHARS = 8000;
const TRANSLATE_CAPTION_DEDUPE_WINDOW_MS = 500;
const MAX_TRANSLATE_RECONNECT_ATTEMPTS = 6;

function closeQuietly(
  session: GeminiLiveTranslateSessionLike | null | undefined
): void {
  try {
    session?.close();
  } catch {
    // ignore
  }
}

function hasNonSilentPcm16Base64(base64: string): boolean {
  const pcm = Buffer.from(base64, 'base64');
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
  return counted > 0 && Math.sqrt(sumSq / counted) >= SILENCE_RMS_THRESHOLD;
}

function primaryLanguageTag(languageCode: string | undefined): string {
  if (typeof languageCode !== 'string') return '';
  return languageCode.trim().toLowerCase().split(/[-_]/)[0] ?? '';
}

/**
 * Gemini Live Translate only accepts Thai + the configured partner language.
 * Estonian partner sessions additionally tolerate Soniox/Gemini `fi`/`en`
 * mis-tags on Latin-script Estonian/English loanwords.
 */
function isAllowedTranslateInputLanguage(
  languageCode: string | undefined,
  partnerLang: PartnerLanguage
): boolean {
  const primary = primaryLanguageTag(languageCode);
  if (!primary) return true;
  if (primary === 'th' || primary === partnerLang) return true;
  if (partnerLang === 'et' && (primary === 'en' || primary === 'fi')) return true;
  return false;
}

async function defaultOpenLiveTranslateSession(
  params: OpenGeminiLiveTranslateSessionParams
): Promise<GeminiLiveTranslateSessionLike> {
  const client = new GoogleGenAI({ apiKey: params.apiKey });
  let settled = false;
  let session: GeminiLiveTranslateSessionLike | null = null;
  const setupTimeoutMs =
    typeof params.setupTimeoutMs === 'number' &&
    Number.isFinite(params.setupTimeoutMs) &&
    params.setupTimeoutMs > 0
      ? Math.round(params.setupTimeoutMs)
      : GEMINI_LIVE_TRANSLATE_CONNECT_TIMEOUT_SEC * 1000;
  const setupTimeoutLabel =
    setupTimeoutMs === GEMINI_LIVE_TRANSLATE_CONNECT_TIMEOUT_SEC * 1000
      ? `${GEMINI_LIVE_TRANSLATE_CONNECT_TIMEOUT_SEC}s`
      : `${setupTimeoutMs}ms`;
  return await new Promise<GeminiLiveTranslateSessionLike>((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      closeQuietly(session);
      reject(
        new Error(
          `Gemini Live Translate (${params.model}) setup timed out after ${setupTimeoutLabel}.`
        )
      );
    }, setupTimeoutMs);

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      closeQuietly(session);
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
          closeQuietly(opened);
          return;
        }
        // Some emulators/tests resolve without a setupComplete callback; resolve shortly after.
        setTimeout(() => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          resolve(opened);
        }, GEMINI_LIVE_TRANSLATE_SETUP_COMPLETE_FALLBACK_MS);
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
  const sessionRotateMs =
    typeof options.rotateSessionMs === 'number' &&
    Number.isFinite(options.rotateSessionMs) &&
    options.rotateSessionMs > 0
      ? options.rotateSessionMs
      : GEMINI_LIVE_TRANSLATE_MAX_SESSION_MS;
  const idleTeardownMs =
    typeof options.idleTeardownMs === 'number' &&
    Number.isFinite(options.idleTeardownMs) &&
    options.idleTeardownMs > 0
      ? Math.round(options.idleTeardownMs)
      : GEMINI_LIVE_TRANSLATE_IDLE_TEARDOWN_MS;
  const initialStartupTimeoutMs =
    typeof options.connectTimeoutMs === 'number' &&
    Number.isFinite(options.connectTimeoutMs) &&
    options.connectTimeoutMs > 0
      ? Math.round(options.connectTimeoutMs)
      : GEMINI_LIVE_TRANSLATE_INITIAL_STARTUP_TIMEOUT_MS;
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
    currentInputText: '',
    openingBufferOpen: true,
    bufferedTranscriptChunks: [],
    outputValidated: false,
    emittedAudio: false,
    guardrailRejected: false,
    foreignLanguageRejected: false,
    suppressedOutputUntilInput: false,
    pendingConfigRotate: false,
    heldAudioBase64: [],
    heldAudioBytes: 0,
    heldAudioTimer: null,
    reconnectAttempt: 0,
    active: true,
    pendingAudioBase64: [],
    pendingAudioBytes: 0,
  }));
  const primarySlot = slots[0]!;
  let silentAudioStreakMs = 0;
  let isIdleAudioPaused = false;
  let pendingPeriodicRotate = false;
  let periodicRotateDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
  let lastInputCaption: {
    slot: TranslateSlot;
    text: string;
    at: number;
  } | null = null;

  const clearPeriodicRotateDeadline = () => {
    if (periodicRotateDeadlineTimer) {
      clearTimeout(periodicRotateDeadlineTimer);
      periodicRotateDeadlineTimer = null;
    }
  };

  const clearHeldAudio = (slot: TranslateSlot) => {
    if (slot.heldAudioTimer) {
      clearTimeout(slot.heldAudioTimer);
      slot.heldAudioTimer = null;
    }
    slot.heldAudioBase64.length = 0;
    slot.heldAudioBytes = 0;
  };

  const resetPendingAudio = (slot: TranslateSlot) => {
    slot.pendingAudioBase64.length = 0;
    slot.pendingAudioBytes = 0;
  };

  const clearTimers = (slot: TranslateSlot) => {
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
    if (slot.rotateTimer) {
      clearTimeout(slot.rotateTimer);
      slot.rotateTimer = null;
    }
    clearHeldAudio(slot);
  };

  const closeSlot = (slot: TranslateSlot) => {
    slot.generation += 1;
    clearTimers(slot);
    const session = slot.session;
    slot.session = null;
    slot.openPending = false;
    resetPendingAudio(slot);
    slot.currentTurnId = null;
    slot.currentOutputText = '';
    slot.currentInputText = '';
    slot.bufferedTranscriptChunks = [];
    slot.openingBufferOpen = true;
    slot.outputValidated = false;
    slot.emittedAudio = false;
    slot.guardrailRejected = false;
    slot.foreignLanguageRejected = false;
    slot.suppressedOutputUntilInput = false;
    slot.pendingConfigRotate = false;
    if (session) closeQuietly(session);
  };

  const cleanupAll = () => {
    pendingPeriodicRotate = false;
    clearPeriodicRotateDeadline();
    for (const slot of slots) {
      slot.active = false;
      closeSlot(slot);
    }
  };

  const ensureTurnId = (slot: TranslateSlot): number => {
    if (slot.currentTurnId === null) {
      slot.currentTurnId = nextTurnId++;
      slot.currentOutputText = '';
      slot.openingBufferOpen = true;
      slot.bufferedTranscriptChunks = [];
      slot.outputValidated = false;
      slot.emittedAudio = false;
      slot.guardrailRejected = false;
      clearHeldAudio(slot);
    }
    return slot.currentTurnId;
  };

  const slotLangs = (slot: TranslateSlot): LiveTurnLanguagePair => ({
    sourceLang:
      slot.targetLang === 'th'
        ? slot.sourceLang === 'et'
          ? 'et'
          : 'en'
        : 'th',
    targetLang: slot.targetLang,
  });

  const slotKnownTerms = (): string[] =>
    [
      params.enSpeakerName,
      params.thSpeakerName,
      ...(params.speakerMemory?.vocabulary ?? []),
      ...(params.sessionGlossary
        ? params.sessionGlossary.split(/[,;\n]/).map((term) => term.trim())
        : []),
    ].filter((term): term is string => typeof term === 'string' && term.trim().length >= 2);

  const isPhantomInputForDirection = (cleanedInput: string): boolean => {
    if (!cleanedInput || HARD_NON_SPEECH_PHANTOM_RE.test(cleanedInput)) {
      return true;
    }
    const thaiCheckLang = 'th' as unknown as PartnerLanguage;
    if (params.direction === 'auto') {
      return (
        isForeignOrNoiseHallucination(cleanedInput, thaiCheckLang) &&
        isForeignOrNoiseHallucination(cleanedInput, params.partnerLang)
      );
    }
    if (params.direction === 'en-to-th' || params.direction === 'et-to-th') {
      return isForeignOrNoiseHallucination(cleanedInput, params.partnerLang);
    }
    return isForeignOrNoiseHallucination(cleanedInput, thaiCheckLang);
  };

  const validateSlotTurn = (slot: TranslateSlot, isFinal: boolean) =>
    evaluateLiveOutputGate({
      outputText: slot.currentOutputText,
      sourceText: slot.currentInputText,
      guardrailSourceText: slot.currentInputText || '',
      targetLang: slot.targetLang,
      sourceLang: slotLangs(slot).sourceLang,
      partnerLang: params.partnerLang,
      isFinal,
      knownTerms: slotKnownTerms(),
      recentContext: params.recentContext,
    });

  const flushBufferedTranscripts = (slot: TranslateSlot) => {
    if (slot.currentTurnId === null || slot.bufferedTranscriptChunks.length === 0) {
      return;
    }
    const turnId = slot.currentTurnId;
    slot.openingBufferOpen = false;
    const chunks = slot.bufferedTranscriptChunks.splice(0);
    for (const chunk of chunks) {
      if (closed || isAborted()) break;
      options.onOutputTranscript(chunk, turnId, slotLangs(slot));
    }
  };

  const flushHeldAudio = (slot: TranslateSlot) => {
    if (
      !slot.outputValidated ||
      slot.guardrailRejected ||
      slot.suppressedOutputUntilInput ||
      outputAudioMuted ||
      slot.currentTurnId === null
    ) {
      clearHeldAudio(slot);
      return;
    }
    const turnId = slot.currentTurnId;
    const chunks = slot.heldAudioBase64.splice(0);
    slot.heldAudioBytes = 0;
    if (slot.heldAudioTimer) {
      clearTimeout(slot.heldAudioTimer);
      slot.heldAudioTimer = null;
    }
    for (const data of chunks) {
      if (
        closed ||
        isAborted() ||
        slot.guardrailRejected ||
        slot.suppressedOutputUntilInput ||
        slot.currentTurnId !== turnId
      ) {
        break;
      }
      slot.emittedAudio = true;
      options.onAudioChunk(data, turnId, slot.targetLang);
    }
  };

  const emitOrHoldAudio = (slot: TranslateSlot, data: string) => {
    if (
      closed ||
      isAborted() ||
      outputAudioMuted ||
      slot.guardrailRejected ||
      slot.suppressedOutputUntilInput ||
      !data
    ) {
      return;
    }
    const turnId = ensureTurnId(slot);
    if (slot.outputValidated) {
      slot.emittedAudio = true;
      options.onAudioChunk(data, turnId, slot.targetLang);
      return;
    }
    slot.heldAudioBase64.push(data);
    slot.heldAudioBytes += decodedBase64ByteLength(data);
    while (
      slot.heldAudioBase64.length > MAX_TRANSLATE_HELD_AUDIO_CHUNKS ||
      slot.heldAudioBytes > MAX_PENDING_BASE64_AUDIO_BYTES
    ) {
      const removed = slot.heldAudioBase64.shift();
      if (removed === undefined) {
        slot.heldAudioBytes = 0;
        break;
      }
      slot.heldAudioBytes = Math.max(
        0,
        slot.heldAudioBytes - decodedBase64ByteLength(removed)
      );
    }
    if (!slot.heldAudioTimer) {
      slot.heldAudioTimer = setTimeout(() => {
        slot.heldAudioTimer = null;
        if (closed || isAborted()) {
          clearHeldAudio(slot);
          return;
        }
        if (!slot.outputValidated) {
          // Prefer dropping audio over speaking unvalidated output.
          clearHeldAudio(slot);
        } else {
          flushHeldAudio(slot);
        }
      }, LIVE_AUDIO_HOLD_BUDGET_MS);
      slot.heldAudioTimer.unref?.();
    }
  };

  const rejectSlotTurn = (
    slot: TranslateSlot,
    turnId: number,
    verdict: { reason?: string; detail?: string }
  ) => {
    const shouldSettleActiveTurn =
      slot.currentTurnId === turnId && !slot.openPending;
    slot.guardrailRejected = true;
    slot.outputValidated = false;
    slot.bufferedTranscriptChunks = [];
    clearHeldAudio(slot);
    slot.suppressedOutputUntilInput = true;
    emitGuardrailReject(
      turnId,
      slot.targetLang,
      verdict.reason ?? 'meta_commentary',
      verdict.detail
    );
    if (shouldSettleActiveTurn) {
      resetSlotTurnState(slot);
      options.onTurnComplete(true, turnId, slotLangs(slot));
    }
    if (!closed && !isAborted() && !slot.openPending) {
      void rebindSlot(slot, 'rotate');
    }
  };

  const rejectInvalidFinalTurn = (
    slot: TranslateSlot,
    turnId: number
  ): boolean => {
    let rejected = slot.guardrailRejected;
    if (
      !rejected &&
      !slot.suppressedOutputUntilInput &&
      slot.currentOutputText.trim()
    ) {
      const finalVerdict = validateSlotTurn(slot, true);
      if (!finalVerdict.ok) {
        rejected = true;
        slot.guardrailRejected = true;
        rejectSlotTurn(slot, turnId, finalVerdict);
      }
    }
    return rejected;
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

  const resetSlotTurnState = (slot: TranslateSlot) => {
    clearHeldAudio(slot);
    slot.currentTurnId = null;
    slot.currentOutputText = '';
    slot.currentInputText = '';
    slot.openingBufferOpen = true;
    slot.bufferedTranscriptChunks = [];
    slot.outputValidated = false;
    slot.emittedAudio = false;
    slot.guardrailRejected = false;
    slot.foreignLanguageRejected = false;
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
        inputTranscription?: { text?: string; languageCode?: string };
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
    const langs = slotLangs(slot);

    if (content.inputTranscription?.text) {
      const cleanedInput = cleanLiveTranscript(
        content.inputTranscription.text
      );
      const rawLanguageCode = content.inputTranscription.languageCode;
      if (!isPhantomInputForDirection(cleanedInput)) {
        const allowedLanguage = isAllowedTranslateInputLanguage(
          rawLanguageCode,
          params.partnerLang
        );
        if (!allowedLanguage) {
          // Reject/suppress foreign speech instead of translating a third language.
          const detail = primaryLanguageTag(rawLanguageCode) || rawLanguageCode || 'unknown';
          if (!slot.foreignLanguageRejected) {
            const rejectedTurnId = slot.currentTurnId;
            if (rejectedTurnId !== null) {
              rejectSlotTurn(slot, rejectedTurnId, {
                reason: 'foreign_language',
                detail,
              });
            } else {
              options.onGuardrailEvent?.({
                targetLang: slot.targetLang,
                reason: 'foreign_language',
                detail,
                action: 'rejected',
                atMs: Date.now(),
              });
            }
          }
          slot.suppressedOutputUntilInput = true;
          slot.outputValidated = false;
          slot.bufferedTranscriptChunks = [];
          clearHeldAudio(slot);
          slot.guardrailRejected = true;
          slot.foreignLanguageRejected = true;
        } else {
          // Only a fresh genuine input transcript clears post-cancel suppression;
          // raw 20ms audio frames must never clear it.
          slot.suppressedOutputUntilInput = false;
          if (slot.foreignLanguageRejected) {
            slot.guardrailRejected = false;
            slot.foreignLanguageRejected = false;
          }
          slot.currentInputText = (slot.currentInputText + cleanedInput).slice(0, MAX_TRANSLATE_INPUT_TEXT_CHARS);
          const taggedPrimary = primaryLanguageTag(rawLanguageCode);
          const detectedSourceLang = detectPrimaryLanguage(
            cleanedInput,
            params.partnerLang
          );
          const sourceLang: LanguageCode =
            detectedSourceLang === 'th' || taggedPrimary === 'th'
              ? 'th'
              : params.partnerLang;
          // In Auto mode both direction-locked slots receive the same mic audio.
          // Emit each input caption once, from the slot that owns the detected source language.
          const ownerSlot =
            slots.find(
              (candidate) =>
                candidate.active &&
                slotLangs(candidate).sourceLang === sourceLang
            ) ??
            (slot === primarySlot ? slot : undefined);
          if (ownerSlot === slot) {
            const targetLang: LanguageCode =
              sourceLang === 'th' ? params.partnerLang : 'th';
            const turnId = ensureTurnId(slot);
            const now = Date.now();
            const duplicateFromOtherSlot =
              lastInputCaption !== null &&
              lastInputCaption.slot !== slot &&
              lastInputCaption.text === cleanedInput &&
              now - lastInputCaption.at < TRANSLATE_CAPTION_DEDUPE_WINDOW_MS;
            if (!duplicateFromOtherSlot) {
              lastInputCaption = { slot, text: cleanedInput, at: now };
              options.onInputTranscript(cleanedInput, turnId, {
                sourceLang,
                targetLang,
              });
            }
          }
        }
      }
    }

    if (
      content.outputTranscription?.text &&
      !slot.guardrailRejected &&
      !slot.suppressedOutputUntilInput
    ) {
      const text = content.outputTranscription.text;
      const turnId = ensureTurnId(slot);
      slot.currentOutputText += text;
      const verdict = validateSlotTurn(slot, false);
      if (!verdict.ok) {
        rejectSlotTurn(slot, turnId, verdict);
      } else {
        slot.outputValidated = true;
        if (slot.openingBufferOpen) {
          slot.bufferedTranscriptChunks.push(text);
          if (
            shouldReleaseLiveOutputBuffer({
              outputText: slot.currentOutputText,
              sourceText: slot.currentInputText,
              guardrailSourceText: slot.currentInputText || '',
              targetLang: slot.targetLang,
              partnerLang: params.partnerLang,
              knownTerms: slotKnownTerms(),
              recentContext: params.recentContext,
            })
          ) {
            flushBufferedTranscripts(slot);
          }
        } else {
          options.onOutputTranscript(text, turnId, langs);
        }
        flushHeldAudio(slot);
      }
    }

    if (
      !slot.guardrailRejected &&
      !slot.suppressedOutputUntilInput &&
      !outputAudioMuted
    ) {
      const parts = content.modelTurn?.parts ?? [];
      for (const part of parts) {
        const data = part?.inlineData?.data;
        if (typeof data === 'string' && data.length > 0) {
          emitOrHoldAudio(slot, data);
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
      let rejected = slot.guardrailRejected;
      const generationBefore = slot.generation;
      let settledByRotate = false;
      if (hadTurn && !rejected && !slot.suppressedOutputUntilInput) {
        rejected = rejectInvalidFinalTurn(slot, turnId);
        if (slot.generation !== generationBefore) {
          settledByRotate = true;
        } else {
          if (!rejected && slot.openingBufferOpen) {
            flushBufferedTranscripts(slot);
          }
          if (!rejected) {
            flushHeldAudio(slot);
          }
        }
      }
      if (!settledByRotate) {
        const hadAudio = slot.emittedAudio;
        resetSlotTurnState(slot);
        if (hadTurn) {
          options.onTurnComplete(rejected || (!output && !hadAudio), turnId, {
            sourceLang: langs.sourceLang,
            targetLang: langs.targetLang,
          });
        }
      }
      maybeRebindPendingConfigSlot(slot);
      maybeRunDeferredPeriodicRotate();
    }
  };

  const completeActiveTurnForRebind = (slot: TranslateSlot) => {
    if (slot.currentTurnId === null) {
      resetSlotTurnState(slot);
      return;
    }
    const turnId = slot.currentTurnId;
    const output = slot.currentOutputText;
    const rejected = rejectInvalidFinalTurn(slot, turnId);
    if (!rejected && slot.openingBufferOpen) flushBufferedTranscripts(slot);
    if (!rejected) flushHeldAudio(slot);
    const hadAudio = slot.emittedAudio;
    resetSlotTurnState(slot);
    options.onTurnComplete(rejected || (!output && !hadAudio), turnId, {
      sourceLang: slot.targetLang === 'th' ? slot.sourceLang : 'th',
      targetLang: slot.targetLang,
    });
  };

  const scheduleIdleTeardown = (slot: TranslateSlot) => {
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    slot.idleTimer = setTimeout(() => {
      if (closed || isAborted() || !slot.active) return;
      if (Date.now() - lastAudioAt >= idleTeardownMs) {
        // Graceful teardown before the 120s inactivity disconnect. Settle any
        // in-progress turn first so the client never hangs without turnComplete.
        completeActiveTurnForRebind(slot);
        closeSlot(slot);
      } else {
        scheduleIdleTeardown(slot);
      }
    }, idleTeardownMs);
    slot.idleTimer.unref?.();
  };

  const failReconnectExhausted = () => {
    if (closed) return;
    closed = true;
    cleanupAll();
    const message =
      'Gemini Live Translate could not reconnect after repeated attempts.';
    options.onRuntimeError?.(message);
    options.onRuntimeClose?.(1011, message);
  };

  const buildSlotInstruction = (slot: TranslateSlot) =>
    buildGeminiLiveTranslateInstruction({
      targetLanguageCode: slot.targetLang,
      sourceLang: slot.targetLang === 'th' ? params.partnerLang : 'th',
      tone: params.tone,
      speakerGender:
        slot.targetLang === 'th'
          ? params.enSpeakerGender
          : params.thSpeakerGender,
      speakerMemory: params.speakerMemory,
      sessionGlossary: params.sessionGlossary,
      scenePreset: params.scenePreset,
      enSpeakerName: params.enSpeakerName,
      thSpeakerName: params.thSpeakerName,
      ...(params.partnerProfile
        ? {
            register: params.partnerProfile.register,
            politeParticle: params.partnerProfile.politeParticle,
            glossary: params.partnerProfile.customGlossary,
            relationshipPreset: params.partnerProfile.relationshipPreset,
          }
        : {}),
    });

  const buildSlotConfig = (slot: TranslateSlot, instruction: string) =>
    buildGeminiLiveTranslateConfig({
      targetLanguageCode: slot.targetLang,
      partnerLang: params.partnerLang,
      systemInstruction: instruction,
      model,
      voiceName: resolveGeminiLiveTranslateVoiceName(
        slot.targetLang,
        slot.targetLang === 'th'
          ? params.enSpeakerGender
          : params.thSpeakerGender
      ),
    });

  const flushSlotPendingAudio = (
    slot: TranslateSlot,
    session: GeminiLiveTranslateSessionLike
  ) => {
    const pendingAudio = slot.pendingAudioBase64.splice(0);
    slot.pendingAudioBytes = 0;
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
  };

  const armSlotRotateTimer = (slot: TranslateSlot) => {
    if (slot.rotateTimer) clearTimeout(slot.rotateTimer);
    slot.rotateTimer = setTimeout(() => {
      if (!closed && !isAborted() && slot.active) {
        requestPeriodicRotate();
      }
    }, sessionRotateMs);
    slot.rotateTimer.unref?.();
  };

  const initialSetupState: { firstErrorMessage: string | null } = {
    firstErrorMessage: null,
  };

  const openSessionWithTimeout = async (
    openParams: OpenGeminiLiveTranslateSessionParams,
    timeoutMs: number | null
  ): Promise<GeminiLiveTranslateSessionLike> => {
    const sessionPromise = openSession(openParams);
    if (timeoutMs === null) return sessionPromise;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;
    try {
      return await Promise.race([
        sessionPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(
              new Error(
                `Gemini Live Translate (${model}) setup timed out after ${timeoutMs}ms.`
              )
            );
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } catch (err) {
      if (timedOut) {
        void sessionPromise.then(
          (lateSession) => closeQuietly(lateSession),
          () => {}
        );
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const rebindSlot = async (
    slot: TranslateSlot,
    reason: 'initial' | 'go_away' | 'rotate' | 'reconnect' | 'idle'
  ): Promise<void> => {
    if (closed || isAborted() || !slot.active) return;
    if (slot.openPending) return;
    if (reason === 'reconnect' && slot.reconnectAttempt >= MAX_TRANSLATE_RECONNECT_ATTEMPTS) {
      if (slot.active) {
        slot.active = false;
        failReconnectExhausted();
      }
      return;
    }
    slot.pendingConfigRotate = false;
    slot.openPending = true;
    const myGeneration = ++slot.generation;
    const isInitialSetup = reason === 'initial';
    completeActiveTurnForRebind(slot);
    const previous = slot.session;
    try {
      if (reason === 'reconnect') {
        slot.reconnectAttempt += 1;
        const backoffMs =
          options.reconnectBackoffMs?.(slot.reconnectAttempt) ??
          geminiLiveTranslateBackoffMs(slot.reconnectAttempt);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, backoffMs);
          timer.unref?.();
        });
        if (closed || isAborted() || !slot.active || slot.generation !== myGeneration) {
          if (slot.generation === myGeneration) slot.openPending = false;
          return;
        }
      }
      const instruction = buildSlotInstruction(slot);
      const config = buildSlotConfig(slot, instruction);
      const session = await openSessionWithTimeout(
        {
          apiKey,
          model,
          config,
          ...(isInitialSetup
            ? { setupTimeoutMs: initialStartupTimeoutMs }
            : {}),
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
              closeQuietly(failed);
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
        },
        isInitialSetup ? initialStartupTimeoutMs : null
      );
      if (
        closed ||
        isAborted() ||
        !slot.active ||
        slot.generation !== myGeneration
      ) {
        closeQuietly(session);
        if (slot.generation === myGeneration) slot.openPending = false;
        return;
      }
      slot.session = session;
      slot.openPending = false;
      slot.reconnectAttempt = 0;
      if (previous && previous !== session) {
        closeQuietly(previous);
      }
      flushSlotPendingAudio(slot, session);
      scheduleIdleTeardown(slot);
      armSlotRotateTimer(slot);
      if (slot.pendingConfigRotate) {
        slot.pendingConfigRotate = false;
        void rebindSlot(slot, 'rotate');
      }
    } catch (err) {
      if (slot.generation === myGeneration) slot.openPending = false;
      if (closed || isAborted() || !slot.active || slot.generation !== myGeneration) {
        return;
      }
      if (previous) closeQuietly(previous);
      slot.session = null;
      const detail = err instanceof Error ? err.message : String(err);
      if (isInitialSetup && !initialSetupState.firstErrorMessage) {
        initialSetupState.firstErrorMessage =
          detail.trim().length > 0 ? detail : String(err);
      }
      options.onHealthEvent?.({
        code: 'model_fallback',
        severity: 'warn',
        message: isInitialSetup
          ? 'Live Translate initial setup failed.'
          : 'Live Translate reconnect failed — retrying.',
        detail,
      });
      if (isInitialSetup) {
        return;
      }
      if (slot.reconnectAttempt < MAX_TRANSLATE_RECONNECT_ATTEMPTS) {
        void rebindSlot(slot, 'reconnect');
      } else {
        slot.active = false;
        failReconnectExhausted();
      }
    }
  };

  const rebindAllSlots = async (reason: 'rotate' | 'config'): Promise<void> => {
    if (reason === 'config') {
      await Promise.all(
        slots.map(async (slot) => {
          if (!slot.active) return;
          if (slot.currentTurnId !== null || slot.openPending) {
            slot.pendingConfigRotate = true;
            return;
          }
          await rebindSlot(slot, 'rotate');
        })
      );
      return;
    }
    await Promise.all(slots.map((slot) => rebindSlot(slot, 'rotate')));
  };

  const maybeRebindPendingConfigSlot = (slot: TranslateSlot) => {
    if (closed || isAborted() || !slot.active || !slot.pendingConfigRotate) {
      return;
    }
    if (slot.currentTurnId !== null || slot.openPending) return;
    slot.pendingConfigRotate = false;
    void rebindSlot(slot, 'rotate');
  };

  const requestPeriodicRotate = () => {
    if (closed || isAborted()) return;
    if (slots.some((slot) => slot.currentTurnId !== null)) {
      if (!pendingPeriodicRotate) {
        pendingPeriodicRotate = true;
        clearPeriodicRotateDeadline();
        periodicRotateDeadlineTimer = setTimeout(() => {
          periodicRotateDeadlineTimer = null;
          if (!pendingPeriodicRotate || closed || isAborted()) return;
          pendingPeriodicRotate = false;
          void rebindAllSlots('rotate');
        }, GEMINI_LIVE_TRANSLATE_PERIODIC_ROTATE_MAX_DEFER_MS);
        periodicRotateDeadlineTimer.unref?.();
      }
      return;
    }
    pendingPeriodicRotate = false;
    clearPeriodicRotateDeadline();
    void rebindAllSlots('rotate');
  };

  const maybeRunDeferredPeriodicRotate = () => {
    if (!pendingPeriodicRotate || closed || isAborted()) return;
    if (slots.some((slot) => slot.currentTurnId !== null)) return;
    pendingPeriodicRotate = false;
    clearPeriodicRotateDeadline();
    void rebindAllSlots('rotate');
  };

  const sendAudioStreamEndToActiveSlots = () => {
    if (closed || isAborted()) return;
    for (const slot of slots) {
      if (!slot.session) continue;
      try {
        slot.session.sendRealtimeInput({ audioStreamEnd: true });
      } catch {
        // ignore
      }
    }
  };

  // Initial connect for all directional slots in parallel; fail startup if none connect.
  await Promise.all(slots.map((slot) => rebindSlot(slot, 'initial')));
  if (slots.every((slot) => slot.session === null)) {
    cleanupAll();
    const detail = initialSetupState.firstErrorMessage?.trim();
    throw new Error(
      detail
        ? `Gemini Live Translate session setup failed: ${detail}`
        : 'Gemini Live Translate session setup failed.'
    );
  }

  return {
    get model() {
      return model;
    },
    sendAudioBase64: (base64Pcm16k: string) => {
      if (closed || isAborted() || !base64Pcm16k) return;
      const now = Date.now();
      lastAudioAt = now;
      const inputRate = params.inputSampleRate === 8000 ? 8000 : 16000;
      const pcmMs =
        ((decodedBase64ByteLength(base64Pcm16k) / 2) / inputRate) * 1000;
      const activeSlots = slots.filter((slot) => slot.active);
      const allSlotsIdle =
        activeSlots.length === 0 ||
        activeSlots.every((slot) => slot.currentTurnId === null);
      if (hasNonSilentPcm16Base64(base64Pcm16k)) {
        silentAudioStreakMs = 0;
        isIdleAudioPaused = false;
      } else if (allSlotsIdle) {
        silentAudioStreakMs += pcmMs;
        if (silentAudioStreakMs >= GEMINI_LIVE_TRANSLATE_IDLE_AUDIO_PAUSE_MS) {
          isIdleAudioPaused = true;
        }
      } else {
        silentAudioStreakMs = 0;
        isIdleAudioPaused = false;
      }
      if (isIdleAudioPaused) return;
      const data = resamplePcm16Base64ForDuplex(base64Pcm16k, inputRate);
      if (!data) return;
      for (const slot of slots) {
        if (!slot.active) continue;
        if (!slot.session || slot.openPending) {
          slot.pendingAudioBase64.push(data);
          slot.pendingAudioBytes += decodedBase64ByteLength(data);
          while (
            slot.pendingAudioBase64.length >
              MAX_TRANSLATE_PENDING_AUDIO_CHUNKS ||
            slot.pendingAudioBytes > MAX_PENDING_BASE64_AUDIO_BYTES
          ) {
            const removed = slot.pendingAudioBase64.shift();
            if (removed === undefined) {
              slot.pendingAudioBytes = 0;
              break;
            }
            slot.pendingAudioBytes = Math.max(
              0,
              slot.pendingAudioBytes - decodedBase64ByteLength(removed)
            );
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
          closeQuietly(failed);
          void rebindSlot(slot, 'reconnect');
        }
      }
    },
    onActivityEnd: () => {
      sendAudioStreamEndToActiveSlots();
    },
    onAudioStreamEnd: () => {
      sendAudioStreamEndToActiveSlots();
    },
    onToneUpdate: (nextTone: ToneRegister) => {
      if (closed || isAborted() || params.tone === nextTone) return;
      params.tone = nextTone;
      void rebindAllSlots('config');
    },
    onGenderUpdate: () => {},
    onVoiceOutputUpdate: (muted: boolean) => {
      if (closed || isAborted()) return;
      outputAudioMuted = muted;
    },
    onContextSeed: (turns: ContextMessage[], _options?: unknown) => {
      if (closed) return;
      params.recentContext = Array.isArray(turns) ? [...turns] : [];
    },
    onCancelPlayback: (turnId?: number) => {
      if (closed || isAborted()) return;
      for (const slot of slots) {
        if (turnId !== undefined && slot.currentTurnId !== turnId) {
          continue;
        }
        if (slot.currentTurnId !== null) {
          options.onBargeIn?.({
            turnId: slot.currentTurnId,
            sourceLang:
              slot.targetLang === 'th' ? slot.sourceLang : 'th',
            text: slot.currentOutputText,
          });
        }
        // Drop stale upstream output/audio for the cancelled turn until the next input.
        slot.suppressedOutputUntilInput = true;
        resetSlotTurnState(slot);
        maybeRebindPendingConfigSlot(slot);
      }
      maybeRunDeferredPeriodicRotate();
    },
    onPlaybackState: (event) => {
      if (closed || isAborted()) return;
      lastAudioAt = Date.now();
      if (event.state === 'ended') {
        const targetTurnId =
          typeof event.turnId === 'number' && event.turnId > 0
            ? event.turnId
            : undefined;
        const activeSlotsWithTurns = slots.filter(
          (slot) => slot.active && slot.currentTurnId !== null
        );
        // Without an explicit turnId, only settle when exactly one turn is in flight.
        // With multiple concurrent slot turns, never blindly complete unrelated turns.
        const targetSlots =
          targetTurnId !== undefined
            ? activeSlotsWithTurns.filter(
                (slot) => slot.currentTurnId === targetTurnId
              )
            : activeSlotsWithTurns.length === 1
            ? activeSlotsWithTurns
            : [];
        for (const slot of targetSlots) {
          if (slot.currentTurnId === null) continue;
          const turnId = slot.currentTurnId;
          const output = slot.currentOutputText;
          const generationBefore = slot.generation;
          const rejected = rejectInvalidFinalTurn(slot, turnId);
          if (slot.generation !== generationBefore) {
            maybeRebindPendingConfigSlot(slot);
            continue;
          }
          if (!rejected && slot.openingBufferOpen) {
            flushBufferedTranscripts(slot);
          }
          if (!rejected) flushHeldAudio(slot);
          const hadAudio = slot.emittedAudio;
          resetSlotTurnState(slot);
          options.onTurnComplete(rejected || (!output && !hadAudio), turnId, {
            sourceLang: slot.targetLang === 'th' ? slot.sourceLang : 'th',
            targetLang: slot.targetLang,
          });
          maybeRebindPendingConfigSlot(slot);
        }
        maybeRunDeferredPeriodicRotate();
      }
    },
    updatePartnerProfile: (profile) => {
      if (closed || isAborted()) return;
      // Setup-only systemInstruction: rotate sessions cleanly to apply changes.
      const nextProfile = profile ?? undefined;
      if (JSON.stringify(nextProfile) === JSON.stringify(params.partnerProfile)) return;
      params.partnerProfile = nextProfile;
      void rebindAllSlots('config');
    },
    updateMemory: (update) => {
      if (closed || isAborted()) return;
      let instructionsChanged = false;
      if (
        update.speakerMemory !== undefined &&
        JSON.stringify(update.speakerMemory) !==
          JSON.stringify(params.speakerMemory)
      ) {
        params.speakerMemory = update.speakerMemory;
        instructionsChanged = true;
      }
      if (
        update.sessionGlossary !== undefined &&
        update.sessionGlossary !== params.sessionGlossary
      ) {
        params.sessionGlossary = update.sessionGlossary;
        instructionsChanged = true;
      }
      if (
        update.scenePreset !== undefined &&
        update.scenePreset !== params.scenePreset
      ) {
        params.scenePreset = update.scenePreset;
        instructionsChanged = true;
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
      if (instructionsChanged) {
        void rebindAllSlots('config');
      }
    },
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
