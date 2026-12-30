import { GoogleGenAI } from '@google/genai';
import type {
  ContextMessage,
  LanguageCode,
  PartnerProfile,
  SpeakerGender,
  ToneRegister,
} from './shared/types/translator.ts';
import {
  GEMINI_LIVE_DUPLEX_INPUT_SAMPLE_RATE,
  GEMINI_LIVE_DUPLEX_KEEPALIVE_INTERVAL_MS,
  GEMINI_LIVE_DUPLEX_MODEL,
  buildDuplexSilencePcmBase64,
  buildGeminiLiveDuplexInteractionConfig,
  buildGeminiLiveDuplexInterpretationInstruction,
  resamplePcm16Base64ForDuplex,
  resolveDuplexLanguagePair,
} from './shared/utils/geminiLiveDuplexLogic.ts';
import type {
  ClientPlaybackStateEvent,
  SanitizedAmbientUpdate,
  SanitizedGatheringSpeakerUpdate,
  SanitizedMemoryUpdate,
} from './shared/utils/liveProtocolLogic.ts';
import {
  cleanLiveTranscript,
  isForeignOrNoiseHallucination,
} from './shared/utils/liveTranscriptLogic.ts';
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

export interface DuplexSessionLike {
  readonly interactionId?: string;
  send(event: Record<string, unknown>): Promise<void> | void;
  receive(): AsyncIterable<Record<string, unknown>>;
  complete?(): Promise<void> | void;
  cancel?(): Promise<void> | void;
  detach?(): void;
  close?(): void;
}

export interface OpenGeminiLiveDuplexSessionParams {
  apiKey: string;
  instruction: string;
  inputSampleRate: 16000;
  /** Set on reconnect to resume the same interaction. */
  interactionId?: string;
}

export type OpenGeminiLiveDuplexSessionFn = (
  params: OpenGeminiLiveDuplexSessionParams
) => Promise<DuplexSessionLike>;

export interface GeminiLiveDuplexBridgeOptions
  extends ConnectUnifiedLiveBridgeOptions {
  duplexApiKey?: string;
  /** Deterministic test seam. */
  openDuplexSession?: OpenGeminiLiveDuplexSessionFn;
}

const DUPLEX_RECONNECT_DELAYS_MS = [200, 600, 1200] as const;
const DUPLEX_SILENCE_KEEPALIVE_B64 = buildDuplexSilencePcmBase64(
  GEMINI_LIVE_DUPLEX_INPUT_SAMPLE_RATE
);
const DUPLEX_MAX_QUEUED_AUDIO_CHUNKS = 64;
const DUPLEX_MODEL_TURN_QUIET_MS = 700;
const DUPLEX_MODEL_TURN_HARD_QUIET_MS = 1000;
const DUPLEX_INPUT_ONLY_SETTLE_MS = 1500;
const MAX_DUPLEX_HELD_AUDIO_CHUNKS = 32;
const DUPLEX_IDLE_SESSION_ROTATION_MS = 10 * 60 * 1000;
const DUPLEX_IDLE_ROTATION_QUIET_MS = 3_000;
const MAX_DUPLEX_TURN_OUTPUT_CHARS = 8000;
const DUPLEX_AUDIO_APPEND_EVENT = 'input.audio.append';
const DUPLEX_REQUIRES_RECONNECTION_EVENT = 'interaction.requires_reconnection';

// Obvious non-EN/ET/TH phrases that Gemini duplex may transcribe from ambient
// third-language speech; never caption or translate these as conversation turns.
const OBVIOUS_FOREIGN_NOISE_PHRASE_RE =
  /\b(?:xin\s+ch[àa]o|c[ảa]m\s+[ơo]n|gracias|muchas\s+gracias|hola\b|buenos\s+d[ií]as|buenas\s+(?:tardes|noches)|por\s+favor|bonjour|bonsoir|merci(?:\s+beaucoup)?|bonne\s+journ[ée]e|ciao\b|buongiorno|grazie|p[řr]ijetel|dzi[eę]kuj[eę]|привет|здравствуйте|спасибо|пожалуйста|こんにちは|こんばんは|ありがとう|你好|谢谢|안녕하세요|감사합니다|selamat\s+(?:pagi|siang|malam)|terima\s+kasih)\b/iu;

function isObviousForeignNoiseInput(text: string): boolean {
  return OBVIOUS_FOREIGN_NOISE_PHRASE_RE.test(text);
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
  return counted > 0 && Math.sqrt(sumSq / counted) >= 0.005;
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

function toDuplexSession(
  connection: {
    send(event: unknown): Promise<void>;
    receive(): AsyncIterable<unknown>;
    complete(): Promise<void>;
    cancel(): Promise<void>;
    detach(): void;
  },
  interactionId: string
): DuplexSessionLike {
  return {
    interactionId,
    send: (event) => connection.send(event),
    receive: () => connection.receive() as AsyncIterable<Record<string, unknown>>,
    complete: () => connection.complete(),
    cancel: () => connection.cancel(),
    detach: () => connection.detach(),
  };
}

async function defaultOpenGeminiLiveDuplexSession(
  params: OpenGeminiLiveDuplexSessionParams
): Promise<DuplexSessionLike> {
  const ai = new GoogleGenAI({ apiKey: params.apiKey, apiVersion: 'v1beta' });
  let interactionId = params.interactionId;
  if (!interactionId) {
    const config = buildGeminiLiveDuplexInteractionConfig({
      instruction: params.instruction,
      inputSampleRate: params.inputSampleRate,
    });
    const interaction = await ai.interactions.create(config as never);
    interactionId = interaction.id;
  }
  const connection = await ai.interactions.connect(interactionId, {
    transport: 'websocket',
    api_version: 'v1beta',
  });
  return toDuplexSession(connection, interactionId);
}

interface DuplexTurn {
  id: number;
  inputText: string;
  provisionalInputText: string;
  finalInputText: string;
  outputText: string;
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
  pendingAudio: string[];
  pendingAudioBytes: number;
  bufferedTranscriptChunks: string[];
  openingBufferOpen: boolean;
  outputValidated: boolean;
  guardrailRejected: boolean;
  hasModelActivity: boolean;
  hasAudio: boolean;
  cancelled: boolean;
  completed: boolean;
  completionTimer: ReturnType<typeof setTimeout> | null;
  inputOnlyTimer: ReturnType<typeof setTimeout> | null;
  audioTargetTimer: ReturnType<typeof setTimeout> | null;
  modelTranscriptStopped: boolean;
}

interface TranscriptState {
  turnId: number;
  interimText: string;
  finalText: string;
}

export async function connectGeminiLiveDuplexBridge(
  options: GeminiLiveDuplexBridgeOptions
): Promise<SonioxLiveBridgeController> {
  const { params, isAborted } = options;
  const apiKey =
    options.duplexApiKey?.trim() ||
    options.geminiApiKey?.trim() ||
    process.env.GEMINI_API_KEY?.trim() ||
    '';
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Please check your Secrets settings.'
    );
  }
  const openSessionFn =
    options.openDuplexSession ?? defaultOpenGeminiLiveDuplexSession;
  const inputSampleRate = params.inputSampleRate === 8000 ? 8000 : 16000;
  const buildDuplexInstruction = () =>
    buildGeminiLiveDuplexInterpretationInstruction({
      direction: params.direction,
      partnerLang: params.partnerLang,
      tone: params.tone,
      enSpeakerName: params.enSpeakerName,
      thSpeakerName: params.thSpeakerName,
      scenePreset: params.scenePreset,
      sessionGlossary: params.sessionGlossary,
      speakerMemory: params.speakerMemory,
      partnerProfile: params.partnerProfile,
      enSpeakerGender: params.enSpeakerGender,
      thSpeakerGender: params.thSpeakerGender,
    });
  let currentInstruction = buildDuplexInstruction();

  let closed = false;
  let session: DuplexSessionLike | null = null;
  let interactionId: string | undefined;
  let outputMuted = Boolean(params.textOnly);
  let reconnecting = false;
  let reconnectAttempt = 0;
  let pendingIdleRotate = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let lastClientAudioSentAt = 0;
  let lastNonSilentClientAudioAt = 0;
  let lastOutputAudioAt = 0;
  let sessionOpenedAt = Date.now();
  let nextTurnId = 1;
  let activeOutputTurnId: number | null = null;

  const turns = new Map<number, DuplexTurn>();
  const openInputTurnIds: number[] = [];
  const userTranscripts = new Map<string, TranscriptState>();
  const modelTranscripts = new Map<string, TranscriptState>();
  const streamToTurnId = new Map<string, number>();
  const cancelledStreamIds = new Set<string>();
  const pendingAudioWhileReconnecting: string[] = [];
  let pendingAudioWhileReconnectingBytes = 0;
  let suppressOutputUntilUserInput = false;
  const initialDevConfig = { ...(params.devConfig ?? {}) };
  let currentTone: ToneRegister = params.tone;
  let currentEnGender: SpeakerGender = params.enSpeakerGender;
  let currentThGender: SpeakerGender = params.thSpeakerGender;
  const pendingRestartKeys = new Set<string>();

  const isInactive = () => closed || isAborted();

  const hasIncompleteTurn = () =>
    activeOutputTurnId !== null ||
    Array.from(turns.values()).some(
      (turn) => !turn.completed && !turn.cancelled
    );

  const detachQuietly = (target: DuplexSessionLike | null | undefined) => {
    try {
      target?.detach?.();
    } catch {
      // ignore
    }
  };

  const completeAndDetach = (target: DuplexSessionLike) => {
    try {
      const completion = target.complete?.();
      if (completion && typeof completion.finally === 'function') {
        void completion
          .catch(() => {
            // ignore
          })
          .finally(() => detachQuietly(target));
      } else {
        target.detach?.();
      }
    } catch {
      detachQuietly(target);
    }
  };

  const restartAck = () => ({
    appliedDevConfig: {},
    pendingRestartKeys: Array.from(pendingRestartKeys),
  });

  const clearTurnTimers = (turn: DuplexTurn) => {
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

  const getTurnLangs = (turn: DuplexTurn): LiveTurnLanguagePair =>
    resolveDuplexLanguagePair({
      direction: params.direction,
      partnerLang: params.partnerLang,
      sourceText: turn.inputText || turn.provisionalInputText,
      outputText: turn.outputText,
    });

  const updateTurnLangs = (turn: DuplexTurn) => {
    const langs = getTurnLangs(turn);
    turn.sourceLang = langs.sourceLang;
    turn.targetLang = langs.targetLang;
    return langs;
  };

  const createTurn = (): DuplexTurn => {
    const turn: DuplexTurn = {
      id: nextTurnId++,
      inputText: '',
      provisionalInputText: '',
      finalInputText: '',
      outputText: '',
      pendingAudio: [],
      pendingAudioBytes: 0,
      bufferedTranscriptChunks: [],
      openingBufferOpen: true,
      outputValidated: false,
      guardrailRejected: false,
      hasModelActivity: false,
      hasAudio: false,
      cancelled: false,
      completed: false,
      completionTimer: null,
      inputOnlyTimer: null,
      audioTargetTimer: null,
      modelTranscriptStopped: false,
    };
    turns.set(turn.id, turn);
    return turn;
  };

  const removeFromOpenInputQueue = (turnId: number) => {
    const idx = openInputTurnIds.indexOf(turnId);
    if (idx >= 0) openInputTurnIds.splice(idx, 1);
  };

  const bindModelTurn = (): DuplexTurn => {
    if (activeOutputTurnId !== null) {
      const active = turns.get(activeOutputTurnId);
      if (active && !active.completed && !active.cancelled) return active;
    }
    while (openInputTurnIds.length > 0) {
      const id = openInputTurnIds.shift()!;
      const candidate = turns.get(id);
      if (candidate && !candidate.completed && !candidate.cancelled) {
        activeOutputTurnId = id;
        return candidate;
      }
    }
    const turn = createTurn();
    activeOutputTurnId = turn.id;
    return turn;
  };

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

  const clearPendingAudio = (turn: DuplexTurn) => {
    turn.pendingAudio.length = 0;
    turn.pendingAudioBytes = 0;
    if (turn.audioTargetTimer) {
      clearTimeout(turn.audioTargetTimer);
      turn.audioTargetTimer = null;
    }
  };

  const validateTurnOutput = (turn: DuplexTurn, isFinal: boolean) => {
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
    turn: DuplexTurn,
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

  const flushBufferedTranscripts = (turn: DuplexTurn) => {
    if (turn.bufferedTranscriptChunks.length === 0) return;
    const langs = updateTurnLangs(turn);
    turn.openingBufferOpen = false;
    const chunks = turn.bufferedTranscriptChunks.splice(0);
    for (const chunk of chunks) {
      if (isInactive() || turn.completed || turn.guardrailRejected) break;
      options.onOutputTranscript(chunk, turn.id, langs);
    }
  };

  const completeTurn = (turn: DuplexTurn, empty: boolean) => {
    if (turn.completed || isInactive()) return;
    turn.completed = true;
    clearPendingAudio(turn);
    clearTurnTimers(turn);
    removeFromOpenInputQueue(turn.id);
    if (activeOutputTurnId === turn.id) activeOutputTurnId = null;
    for (const [streamId, mappedTurnId] of streamToTurnId.entries()) {
      if (mappedTurnId === turn.id) streamToTurnId.delete(streamId);
    }
    const langs = updateTurnLangs(turn);
    options.onTurnComplete(turn.guardrailRejected ? true : empty, turn.id, {
      sourceLang: langs.sourceLang,
      targetLang: langs.targetLang,
    });
    // Completed/cancelled turns are terminal for all later events; drop them so the map
    // does not retain one entry per conversation turn for the lifetime of a long session.
    turns.delete(turn.id);
    maybeRunPendingIdleRotate();
  };

  const rejectTurn = (
    turn: DuplexTurn,
    verdict: { reason?: string; detail?: string }
  ) => {
    if (turn.completed || turn.guardrailRejected) return;
    turn.guardrailRejected = true;
    turn.bufferedTranscriptChunks = [];
    clearPendingAudio(turn);
    emitGuardrailReject(turn, verdict);
    suppressOutputUntilUserInput = true;
    interactionId = undefined;
    completeTurn(turn, true);
    rotateSessionImmediately('guardrail rejection');
  };

  const finalizeTurn = (turn: DuplexTurn, emptyDefault: boolean) => {
    if (turn.completed || isInactive()) return;
    let empty = emptyDefault || turn.guardrailRejected;
    let guardrailRejectedInFinalize = false;
    if (
      !turn.guardrailRejected &&
      !suppressOutputUntilUserInput &&
      turn.outputText.trim()
    ) {
      const verdict = validateTurnOutput(turn, true);
      if (!verdict.ok) {
        turn.guardrailRejected = true;
        turn.bufferedTranscriptChunks = [];
        clearPendingAudio(turn);
        emitGuardrailReject(turn, verdict);
        suppressOutputUntilUserInput = true;
        interactionId = undefined;
        guardrailRejectedInFinalize = true;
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
    if (guardrailRejectedInFinalize) {
      rotateSessionImmediately('guardrail rejection');
    }
  };

  const scheduleCompletion = (turn: DuplexTurn, delayMs: number) => {
    if (turn.completed || isInactive()) return;
    if (turn.completionTimer) clearTimeout(turn.completionTimer);
    turn.completionTimer = setTimeout(() => {
      turn.completionTimer = null;
      if (isInactive() || turn.completed) return;
      if (!turn.hasModelActivity && !turn.modelTranscriptStopped) {
        finalizeTurn(turn, true);
        return;
      }
      finalizeTurn(turn, false);
    }, delayMs);
    turn.completionTimer.unref?.();
  };

  const armInputOnlySettle = (turn: DuplexTurn) => {
    if (turn.completed || turn.hasModelActivity) return;
    if (turn.inputOnlyTimer) clearTimeout(turn.inputOnlyTimer);
    turn.inputOnlyTimer = setTimeout(() => {
      turn.inputOnlyTimer = null;
      if (isInactive() || turn.completed || turn.hasModelActivity) return;
      // A user turn may still receive a delayed model response; only settle if
      // no output activity showed up at all and the turn is no longer active.
      completeTurn(turn, true);
    }, DUPLEX_INPUT_ONLY_SETTLE_MS);
    turn.inputOnlyTimer.unref?.();
  };

  const markModelActivity = (turn: DuplexTurn) => {
    turn.hasModelActivity = true;
    if (turn.inputOnlyTimer) {
      clearTimeout(turn.inputOnlyTimer);
      turn.inputOnlyTimer = null;
    }
  };

  const emitAudioChunk = (
    turn: DuplexTurn,
    base64Pcm: string,
    targetLang: LanguageCode
  ) => {
    if (
      isInactive() ||
      turn.completed ||
      turn.cancelled ||
      turn.guardrailRejected ||
      !turn.outputValidated ||
      outputMuted
    ) {
      return;
    }
    if (!base64Pcm) return;
    options.onAudioChunk(base64Pcm, turn.id, targetLang);
    turn.hasAudio = true;
    const now = Date.now();
    lastOutputAudioAt = now;
    options.onTurnProgress?.(turn.id);
  };

  const flushPendingAudio = (turn: DuplexTurn) => {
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

  const enqueueOrEmitAudio = (turn: DuplexTurn, base64Pcm: string) => {
    if (
      isInactive() ||
      turn.completed ||
      turn.cancelled ||
      turn.guardrailRejected ||
      outputMuted
    ) {
      return;
    }
    if (!base64Pcm) return;
    markModelActivity(turn);
    if (turn.outputValidated) {
      const langs = updateTurnLangs(turn);
      emitAudioChunk(turn, base64Pcm, langs.targetLang);
      return;
    }
    // Audio-first: hold audio until the matching output transcript validates,
    // bounded by time and decoded bytes; drop instead of speaking unvalidated output.
    turn.pendingAudio.push(base64Pcm);
    turn.pendingAudioBytes += decodedBase64ByteLength(base64Pcm);
    while (
      turn.pendingAudio.length > MAX_DUPLEX_HELD_AUDIO_CHUNKS ||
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
          // Budget expired without a validated transcript: drop unvalidated audio.
          turn.pendingAudio.length = 0;
          turn.pendingAudioBytes = 0;
        }
      }, LIVE_AUDIO_HOLD_BUDGET_MS);
      turn.audioTargetTimer.unref?.();
    }
  };

  const onUserTranscriptStart = (transcriptId: string) => {
    if (userTranscripts.has(transcriptId)) return;
    suppressOutputUntilUserInput = false;
    const turn = createTurn();
    userTranscripts.set(transcriptId, {
      turnId: turn.id,
      interimText: '',
      finalText: '',
    });
    openInputTurnIds.push(turn.id);
  };

  const onUserTranscriptDelta = (
    transcriptId: string,
    text: string,
    isFinalDelta: boolean
  ) => {
    if (!text) return;
    let state = userTranscripts.get(transcriptId);
    if (!state) {
      onUserTranscriptStart(transcriptId);
      state = userTranscripts.get(transcriptId);
      if (!state) return;
    }
    const turn = turns.get(state.turnId);
    if (!turn || turn.completed) return;
    if (isFinalDelta) {
      state.finalText += text;
      turn.finalInputText = state.finalText;
    } else {
      state.interimText += text;
      const cleanProvisional = cleanLiveTranscript(state.interimText);
      turn.provisionalInputText = cleanProvisional;
      const langs = updateTurnLangs(turn);
      options.onInputTranscript(cleanProvisional, turn.id, {
        ...langs,
        provisional: true,
      });
    }
  };

  const onUserTranscriptStop = (transcriptId: string) => {
    const state = userTranscripts.get(transcriptId);
    if (!state) return;
    userTranscripts.delete(transcriptId);
    const turn = turns.get(state.turnId);
    if (!turn || turn.completed) return;
    const rawFinalText = state.finalText || state.interimText;
    const finalText = cleanLiveTranscript(rawFinalText);
    const isForeignOrNoise =
      Boolean(finalText) &&
      (isForeignOrNoiseHallucination(finalText, params.partnerLang) ||
        isObviousForeignNoiseInput(finalText));
    const langs = updateTurnLangs(turn);
    if (state.interimText) {
      options.onInputTranscript('', turn.id, {
        ...langs,
        provisional: true,
      });
    }
    turn.provisionalInputText = '';
    if (isForeignOrNoise) {
      // Reject obvious third-language/foreign noise: never caption it and suppress
      // any model output it may have triggered until the next genuine user input.
      turn.inputText = '';
      suppressOutputUntilUserInput = true;
      interactionId = undefined;
    } else {
      turn.inputText = finalText;
      if (finalText) {
        // No server-side echo tracker runs on the Duplex bridge: do not misreport echoFiltered.
        options.onInputTranscript(finalText, turn.id, {
          ...langs,
          echoFiltered: false,
        });
      }
    }
    if (!turn.hasModelActivity) armInputOnlySettle(turn);
  };

  const onModelTranscriptStart = (transcriptId: string) => {
    if (modelTranscripts.has(transcriptId)) return;
    if (suppressOutputUntilUserInput) return;
    const turn = bindModelTurn();
    markModelActivity(turn);
    modelTranscripts.set(transcriptId, {
      turnId: turn.id,
      interimText: '',
      finalText: '',
    });
  };

  const onModelTranscriptDelta = (
    transcriptId: string,
    text: string,
    isFinalDelta: boolean
  ) => {
    if (suppressOutputUntilUserInput) return;
    let state = modelTranscripts.get(transcriptId);
    if (!state) {
      onModelTranscriptStart(transcriptId);
      state = modelTranscripts.get(transcriptId);
      if (!state) return;
    }
    const turn = turns.get(state.turnId);
    if (!turn || turn.completed || turn.guardrailRejected) return;
    markModelActivity(turn);
    if (isFinalDelta) {
      state.finalText += text;
      turn.outputText = (turn.outputText + text).slice(0, MAX_DUPLEX_TURN_OUTPUT_CHARS);
    } else {
      state.interimText += text;
    }
    updateTurnLangs(turn);
    if (isFinalDelta) {
      const verdict = validateTurnOutput(turn, false);
      if (!verdict.ok) {
        rejectTurn(turn, verdict);
        return;
      }
      turn.outputValidated = turn.outputText.trim().length > 0;
      if (turn.outputValidated) flushPendingAudio(turn);
    }
    scheduleCompletion(turn, DUPLEX_MODEL_TURN_HARD_QUIET_MS);
  };

  const onModelTranscriptStop = (transcriptId: string) => {
    const state = modelTranscripts.get(transcriptId);
    if (!state) return;
    modelTranscripts.delete(transcriptId);
    if (suppressOutputUntilUserInput) return;
    const turn = turns.get(state.turnId);
    if (!turn || turn.completed || turn.guardrailRejected) return;
    markModelActivity(turn);
    const finalText = (state.finalText || state.interimText).trim();
    turn.modelTranscriptStopped = true;
    if (!finalText) {
      clearPendingAudio(turn);
      if (!turn.hasAudio) {
        scheduleCompletion(turn, DUPLEX_MODEL_TURN_QUIET_MS);
      } else {
        scheduleCompletion(turn, DUPLEX_MODEL_TURN_HARD_QUIET_MS);
      }
      return;
    }
    if (!state.finalText) {
      turn.outputText = (turn.outputText + finalText).slice(0, MAX_DUPLEX_TURN_OUTPUT_CHARS);
    }
    updateTurnLangs(turn);
    const verdict = validateTurnOutput(turn, true);
    if (!verdict.ok) {
      rejectTurn(turn, verdict);
      return;
    }
    turn.outputValidated = true;
    const langs = updateTurnLangs(turn);
    if (turn.openingBufferOpen) {
      turn.bufferedTranscriptChunks.push(finalText);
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
      options.onOutputTranscript(finalText, turn.id, langs);
    }
    flushPendingAudio(turn);
    if (!turn.hasAudio) {
      // Transcript-only turn: complete promptly once stopped.
      scheduleCompletion(turn, DUPLEX_MODEL_TURN_QUIET_MS);
    } else {
      scheduleCompletion(turn, DUPLEX_MODEL_TURN_HARD_QUIET_MS);
    }
  };

  const resolveStreamTurn = (streamId: string, forceNew = false): DuplexTurn => {
    const mapped = streamToTurnId.get(streamId);
    const existing = mapped !== undefined ? turns.get(mapped) : undefined;
    // Normal appends may resolve to a cancelled turn so trailing chunks are
    // dropped; a new output.audio.start forces a fresh active turn.
    if (!forceNew && existing) return existing;
    if (
      forceNew &&
      existing &&
      !existing.completed &&
      !existing.cancelled
    ) {
      return existing;
    }
    const candidate = bindModelTurn();
    const fresh =
      candidate.completed || candidate.cancelled ? createTurn() : candidate;
    if (fresh.id !== candidate.id) activeOutputTurnId = fresh.id;
    streamToTurnId.set(streamId, fresh.id);
    return fresh;
  };

  const onOutputAudioEvent = (
    eventType: 'output.audio.start' | 'output.audio.append' | 'output.audio.stop',
    event: Record<string, unknown>
  ) => {
    if (suppressOutputUntilUserInput) return;
    const streamId =
      typeof event.stream_id === 'string' ? event.stream_id : '_default';
    if (eventType === 'output.audio.start') {
      cancelledStreamIds.delete(streamId);
      const turn = resolveStreamTurn(streamId, true);
      markModelActivity(turn);
      scheduleCompletion(turn, DUPLEX_MODEL_TURN_HARD_QUIET_MS);
      return;
    }
    if (cancelledStreamIds.has(streamId)) {
      if (eventType === 'output.audio.stop') {
        cancelledStreamIds.delete(streamId);
      }
      return;
    }
    if (eventType === 'output.audio.append') {
      const turn = resolveStreamTurn(streamId);
      const data = typeof event.data === 'string' ? event.data : '';
      if (data) enqueueOrEmitAudio(turn, data);
      scheduleCompletion(turn, DUPLEX_MODEL_TURN_HARD_QUIET_MS);
      return;
    }
    // output.audio.stop
    const turnId = streamToTurnId.get(streamId) ?? activeOutputTurnId;
    if (turnId === null || turnId === undefined) return;
    const turn = turns.get(turnId);
    if (!turn || turn.completed) return;
    if (turn.cancelled) {
      streamToTurnId.delete(streamId);
      return;
    }
    const delay = turn.modelTranscriptStopped
      ? DUPLEX_MODEL_TURN_QUIET_MS
      : DUPLEX_MODEL_TURN_HARD_QUIET_MS;
    scheduleCompletion(turn, delay);
  };

  const handleEvent = (event: Record<string, unknown>) => {
    if (isInactive()) return;
    const eventType =
      typeof event.event_type === 'string' ? event.event_type : '';
    if (
      eventType === 'goAway' ||
      eventType === 'interaction.go_away' ||
      eventType === 'interaction.goaway' ||
      'goAway' in event ||
      'go_away' in event
    ) {
      scheduleReconnect('server requested goAway');
      return;
    }
    if (!eventType) return;

    switch (eventType) {
      case DUPLEX_REQUIRES_RECONNECTION_EVENT:
        scheduleReconnect('server requested reconnection');
        return;
      case 'interaction.failed':
      case 'error': {
        const err = event.error as { message?: unknown } | undefined;
        const detail =
          typeof err?.message === 'string'
            ? err.message
            : 'Gemini Live Duplex reported an error.';
        options.onRuntimeError(detail);
        handleFatalClose(1011, detail);
        return;
      }
      case 'interaction.cancelled':
      case 'interaction.completed':
        if (reconnecting || closed) return;
        handleFatalClose(1000, 'Gemini Live Duplex interaction ended.');
        return;
      case 'output.transcript.start': {
        const transcriptId =
          typeof event.transcript_id === 'string'
            ? event.transcript_id
            : `tr_${Math.random().toString(36).slice(2)}`;
        const source = event.source === 'user' ? 'user' : 'model';
        if (source === 'user') onUserTranscriptStart(transcriptId);
        else onModelTranscriptStart(transcriptId);
        return;
      }
      case 'output.transcript.delta': {
        const transcriptId =
          typeof event.transcript_id === 'string' ? event.transcript_id : '';
        const text = typeof event.text === 'string' ? event.text : '';
        const isInterim = event.transcription_type === 'interim';
        if (!transcriptId || !text) return;
        if (userTranscripts.has(transcriptId)) {
          onUserTranscriptDelta(transcriptId, text, !isInterim);
        } else if (modelTranscripts.has(transcriptId)) {
          onModelTranscriptDelta(transcriptId, text, !isInterim);
        } else {
          // Missing start event: default to model transcript tracking.
          onModelTranscriptStart(transcriptId);
          onModelTranscriptDelta(transcriptId, text, !isInterim);
        }
        return;
      }
      case 'output.transcript.stop': {
        const transcriptId =
          typeof event.transcript_id === 'string' ? event.transcript_id : '';
        if (!transcriptId) return;
        if (userTranscripts.has(transcriptId)) {
          onUserTranscriptStop(transcriptId);
        } else if (modelTranscripts.has(transcriptId)) {
          onModelTranscriptStop(transcriptId);
        }
        return;
      }
      case 'output.audio.start':
      case 'output.audio.append':
      case 'output.audio.stop':
        onOutputAudioEvent(eventType, event);
        return;
      case 'output.interrupted': {
        const targetId = activeOutputTurnId;
        if (targetId !== null) cancelOutputTurn(targetId);
        return;
      }
      default:
        return;
    }
  };

  const cancelOutputTurn = (turnId?: number) => {
    const target =
      turnId !== undefined
        ? turns.get(turnId)
        : activeOutputTurnId !== null
        ? turns.get(activeOutputTurnId)
        : undefined;
    if (!target) return;
    target.cancelled = true;
    clearPendingAudio(target);
    if (activeOutputTurnId === target.id) activeOutputTurnId = null;
    for (const [streamId, mappedTurnId] of streamToTurnId.entries()) {
      if (mappedTurnId === target.id) {
        streamToTurnId.delete(streamId);
        cancelledStreamIds.add(streamId);
      }
    }
    maybeRunPendingIdleRotate();
  };

  const clearAllTurnTimers = () => {
    for (const turn of turns.values()) clearTurnTimers(turn);
  };

  const handleFatalClose = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    clearTimers();
    clearAllTurnTimers();
    const current = session;
    session = null;
    detachQuietly(current);
    options.onRuntimeClose(code, reason);
  };

  const clearTimers = () => {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const startReceiveLoop = (current: DuplexSessionLike) => {
    void (async () => {
      try {
        for await (const event of current.receive()) {
          if (closed || isAborted()) break;
          if (session !== current) break;
          handleEvent(event);
          if (reconnecting) break;
          if (event.event_type === DUPLEX_REQUIRES_RECONNECTION_EVENT) break;
        }
      } catch (err) {
        if (closed || isAborted() || session !== current) return;
        if (reconnecting) return;
        scheduleReconnect(
          err instanceof Error ? err.message : 'Duplex receive stream failed.'
        );
        return;
      }
      if (closed || isAborted() || session !== current || reconnecting) return;
      scheduleReconnect('Duplex receive stream ended.');
    })();
  };

  const flushPendingAudioWhileReconnecting = () => {
    if (!session || pendingAudioWhileReconnecting.length === 0) return;
    const queued = pendingAudioWhileReconnecting.splice(0);
    pendingAudioWhileReconnectingBytes = 0;
    for (const data of queued) {
      void Promise.resolve(
        session.send({ event_type: DUPLEX_AUDIO_APPEND_EVENT, data })
      ).catch(() => {
        // Ignore dropped flush frames.
      });
    }
  };

  const discardOrphanedTurnsForReconnect = () => {
    userTranscripts.clear();
    modelTranscripts.clear();
    streamToTurnId.clear();
    cancelledStreamIds.clear();
    openInputTurnIds.length = 0;
    for (const turn of Array.from(turns.values())) {
      if (!turn.completed) {
        const langs = updateTurnLangs(turn);
        turn.completed = true;
        turn.cancelled = true;
        clearTurnTimers(turn);
        clearPendingAudio(turn);
        options.onTurnComplete(true, turn.id, {
          sourceLang: langs.sourceLang,
          targetLang: langs.targetLang,
        });
      }
    }
    turns.clear();
    activeOutputTurnId = null;
  };

  const rotateSessionImmediately = (reason: string) => {
    if (closed || isAborted() || reconnecting || reconnectTimer || !session) {
      return;
    }
    pendingIdleRotate = false;
    interactionId = undefined;
    discardOrphanedTurnsForReconnect();
    reconnecting = true;
    const previous = session;
    session = null;
    detachQuietly(previous);
    options.onHealthEvent?.({
      code: 'asr_stall',
      severity: 'warn',
      message: 'Reconnecting full-duplex interpreter…',
      detail: reason,
    });
    void (async () => {
      try {
        const next = await openSessionFn({
          apiKey,
          instruction: currentInstruction,
          inputSampleRate: GEMINI_LIVE_DUPLEX_INPUT_SAMPLE_RATE,
          interactionId: undefined,
        });
        if (closed || isAborted()) {
          detachQuietly(next);
          reconnecting = false;
          return;
        }
        interactionId = next.interactionId;
        session = next;
        reconnecting = false;
        reconnectAttempt = 0;
        sessionOpenedAt = Date.now();
        lastNonSilentClientAudioAt = sessionOpenedAt;
        lastOutputAudioAt = sessionOpenedAt;
        flushPendingAudioWhileReconnecting();
        startReceiveLoop(next);
      } catch (err) {
        reconnecting = false;
        scheduleReconnect(
          err instanceof Error ? err.message : 'Duplex rotation failed.'
        );
      }
    })();
  };

  const maybeRunPendingIdleRotate = () => {
    if (!pendingIdleRotate || closed || isAborted()) return;
    if (hasIncompleteTurn()) return;
    pendingIdleRotate = false;
    rotateSessionImmediately('memory update');
  };

  const scheduleReconnect = (reason: string) => {
    if (closed || isAborted() || reconnecting || reconnectTimer) return;
    if (reconnectAttempt >= DUPLEX_RECONNECT_DELAYS_MS.length) {
      options.onRuntimeError(
        `Gemini Live Duplex connection lost: ${reason}`
      );
      handleFatalClose(1011, reason);
      return;
    }
    discardOrphanedTurnsForReconnect();
    const delay = DUPLEX_RECONNECT_DELAYS_MS[reconnectAttempt] ?? DUPLEX_RECONNECT_DELAYS_MS[2];
    reconnectAttempt += 1;
    reconnecting = true;
    const previous = session;
    session = null;
    detachQuietly(previous);
    options.onHealthEvent?.({
      code: 'asr_stall',
      severity: 'warn',
      message: 'Reconnecting full-duplex interpreter…',
      detail: reason,
    });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void (async () => {
        if (closed || isAborted()) {
          reconnecting = false;
          return;
        }
        try {
          const next = await openSessionFn({
            apiKey,
            instruction: currentInstruction,
            inputSampleRate: GEMINI_LIVE_DUPLEX_INPUT_SAMPLE_RATE,
            interactionId,
          });
          if (closed || isAborted()) {
            detachQuietly(next);
            reconnecting = false;
            return;
          }
          interactionId = next.interactionId ?? interactionId;
          session = next;
          reconnecting = false;
          reconnectAttempt = 0;
          sessionOpenedAt = Date.now();
          lastNonSilentClientAudioAt = sessionOpenedAt;
          lastOutputAudioAt = sessionOpenedAt;
          flushPendingAudioWhileReconnecting();
          startReceiveLoop(next);
        } catch (err) {
          reconnecting = false;
          scheduleReconnect(
            err instanceof Error ? err.message : 'Duplex reconnect failed.'
          );
        }
      })();
    }, delay);
    reconnectTimer.unref?.();
  };

  const initialSession = await openSessionFn({
    apiKey,
    instruction: currentInstruction,
    inputSampleRate: GEMINI_LIVE_DUPLEX_INPUT_SAMPLE_RATE,
  });
  if (closed || isAborted()) {
    detachQuietly(initialSession);
    throw new Error('Client disconnected during Gemini Live Duplex setup.');
  }
  session = initialSession;
  interactionId = initialSession.interactionId;
  sessionOpenedAt = Date.now();
  lastNonSilentClientAudioAt = sessionOpenedAt;
  lastOutputAudioAt = sessionOpenedAt;
  startReceiveLoop(initialSession);

  const maybeRotateIdleSession = () => {
    if (closed || isAborted() || reconnecting || reconnectTimer || !session) return;
    if (pendingIdleRotate) {
      if (hasIncompleteTurn()) return;
      pendingIdleRotate = false;
      rotateSessionImmediately('memory update');
      return;
    }
    const now = Date.now();
    if (now - sessionOpenedAt < DUPLEX_IDLE_SESSION_ROTATION_MS) return;
    if (now - lastOutputAudioAt < DUPLEX_IDLE_ROTATION_QUIET_MS) return;
    if (now - lastNonSilentClientAudioAt < DUPLEX_IDLE_ROTATION_QUIET_MS) return;
    if (hasIncompleteTurn()) return;
    interactionId = undefined;
    scheduleReconnect('idle session rotation');
  };

  keepaliveTimer = setInterval(() => {
    if (closed || isAborted() || reconnecting || !session) return;
    const now = Date.now();
    if (now - lastClientAudioSentAt < GEMINI_LIVE_DUPLEX_KEEPALIVE_INTERVAL_MS) {
      maybeRotateIdleSession();
      return;
    }
    void Promise.resolve(
      session.send({
        event_type: DUPLEX_AUDIO_APPEND_EVENT,
        data: DUPLEX_SILENCE_KEEPALIVE_B64,
      })
    ).catch(() => {
      // Ignore keepalive send race during reconnect.
    });
    maybeRotateIdleSession();
  }, GEMINI_LIVE_DUPLEX_KEEPALIVE_INTERVAL_MS);
  keepaliveTimer.unref?.();

  const controller: SonioxLiveBridgeController = {
    model: GEMINI_LIVE_DUPLEX_MODEL,
    sendAudioBase64: (base64Pcm: string) => {
      if (closed || isAborted() || !base64Pcm) return;
      const data = resamplePcm16Base64ForDuplex(base64Pcm, inputSampleRate);
      if (!data) return;
      if (hasNonSilentPcm16Base64(data)) {
        lastNonSilentClientAudioAt = Date.now();
      }
      if (hasAudiblePcm16Base64(data)) {
        suppressOutputUntilUserInput = false;
      }
      if (!session || reconnecting) {
        pendingAudioWhileReconnecting.push(data);
        pendingAudioWhileReconnectingBytes += decodedBase64ByteLength(data);
        while (
          pendingAudioWhileReconnecting.length >
            DUPLEX_MAX_QUEUED_AUDIO_CHUNKS ||
          pendingAudioWhileReconnectingBytes > MAX_PENDING_BASE64_AUDIO_BYTES
        ) {
          const removed = pendingAudioWhileReconnecting.shift();
          if (removed === undefined) {
            pendingAudioWhileReconnectingBytes = 0;
            break;
          }
          pendingAudioWhileReconnectingBytes = Math.max(
            0,
            pendingAudioWhileReconnectingBytes - decodedBase64ByteLength(removed)
          );
        }
        return;
      }
      lastClientAudioSentAt = Date.now();
      try {
        void Promise.resolve(
          session.send({ event_type: DUPLEX_AUDIO_APPEND_EVENT, data })
        ).catch(() => {
          scheduleReconnect('Duplex audio send failed.');
        });
      } catch {
        scheduleReconnect('Duplex audio send failed.');
      }
    },
    onActivityEnd: () => {
      // Duplex is continuous and does not support manual VAD/turn boundaries.
    },
    onAudioStreamEnd: () => {
      // Duplex is continuous; client mic end does not close the interaction.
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
      if (outputMuted) {
        for (const turn of turns.values()) clearPendingAudio(turn);
      }
    },
    onContextSeed: (turns: ContextMessage[]) => {
      if (closed || isAborted()) return;
      params.recentContext = Array.isArray(turns) ? [...turns] : [];
    },
    onCancelPlayback: (turnId?: number) => {
      if (closed) return;
      cancelOutputTurn(turnId);
    },
    onPlaybackState: (_event: ClientPlaybackStateEvent) => {
      // Playback state is client-managed; Duplex has no server interrupt event.
    },
    onPlaybackProgress: (_event: LivePlaybackProgressEvent) => {
      // Optional progress tracking is not emitted by the Duplex bridge.
    },
    updatePartnerProfile: (_profile: PartnerProfile | null) => {
      pendingRestartKeys.add('partnerProfile');
      return restartAck();
    },
    updateMemory: (update: SanitizedMemoryUpdate) => {
      pendingRestartKeys.add('memory');
      if (closed || isAborted()) return restartAck();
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
        currentInstruction = buildDuplexInstruction();
        interactionId = undefined;
        if (reconnecting || reconnectTimer) {
          pendingIdleRotate = false;
        } else if (hasIncompleteTurn()) {
          pendingIdleRotate = true;
        } else {
          pendingIdleRotate = false;
          rotateSessionImmediately('memory update');
        }
      }
      return restartAck();
    },
    updateAmbient: (_update: SanitizedAmbientUpdate) => {
      // Duplex handles noise filtering internally.
    },
    updateGatheringSpeaker: (_update: SanitizedGatheringSpeakerUpdate) => {
      // Gathering is not supported with Duplex.
    },
    updateDevConfig: (overrides) => {
      const pending = Object.keys(overrides).filter(
        (key) => overrides[key as keyof typeof overrides] !== initialDevConfig[key as keyof typeof initialDevConfig]
      );
      for (const key of pending) pendingRestartKeys.add(key);
      return restartAck();
    },
    getAppliedDevConfig: () => ({}),
    getSttRegion: () => null,
    close: () => {
      if (closed) return;
      closed = true;
      clearTimers();
      clearAllTurnTimers();
      const current = session;
      session = null;
      if (current) completeAndDetach(current);
    },
  };

  return controller;
}
