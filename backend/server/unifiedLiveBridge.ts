import type {
  ContextMessage,
  GatheringSpeakerProfile,
  LanguageCode,
  LiveHealthEvent,
  LivePausePacing,
  LiveScenePreset,
  LiveTurnTelemetry,
  PartnerProfile,
  SpeakerGender,
  SpeakerMemory,
  ToneRegister,
  UncertainSpan,
} from './shared/types/translator.ts';
import { estimatePcm16ChunksDurationMs } from './shared/utils/audioCodec.ts';
import {
  SERVER_SESSION_ONLY_KEYS,
  isGeminiTtsVoice,
  isSonioxTtsVoice,
  resolveServerDevConfig,
  sanitizeServerDevConfig,
  type GeminiTtsVoice,
  type ServerDevConfig,
  type SonioxTtsVoice,
} from './shared/utils/devSettings.ts';
import {
  FaceToFaceVoiceCloneTracker,
  GATHERING_RING_BUFFER_DEFAULT_MS,
  GatheringSpeakerRegistry,
  SpeakerPcmRingBuffer,
  type FaceToFaceVoiceSlot,
} from './shared/utils/gatheringLogic.ts';
import { getLiveModelSpec, parseLiveModel } from './shared/utils/liveModels.ts';
import {
  LIVE_BINARY_AUDIO_HEADER_BYTES,
  LIVE_BINARY_AUDIO_SUPPORTED_VERSIONS,
  LIVE_BINARY_AUDIO_VERSION,
  MAX_LIVE_BINARY_AUDIO_FRAME_BYTES,
  MAX_LIVE_WS_BASE64_AUDIO_CHARS,
  MAX_LIVE_WS_BINARY_AUDIO_BYTES,
  parseLiveBinaryAudioFrame,
  type LiveBinaryAudioFrameInput,
  type LiveBinaryAudioFrameParseRejectionReason,
  type LiveBinaryAudioFrameTelemetry,
} from './httpSecurity.ts';
import { SlidingWindowRateLimiter } from './shared/utils/requestResilience.ts';
import { defaultMetricsRegistry } from './metrics.ts';
import {
  emitUsageTelemetry,
  formatUsageCountersForTelemetry,
  recordUsageSessionCounters,
  type PolishOutcome,
  type UsageSessionStats,
} from './shared/utils/usageTelemetry.ts';
import {
  parseGlossaryTerms,
  type ClientPlaybackStateEvent,
  type SanitizedAmbientUpdate,
  type SanitizedGatheringSpeakerUpdate,
  type SanitizedMemoryUpdate,
} from './shared/utils/liveProtocolLogic.ts';
import {
  cleanLiveTranscript,
  deloopTranscript,
  detectPrimaryLanguage,
  isConfidenceGatedPhantom,
  isForeignOrNoiseHallucination,
  isShortTurnRatePhantom,
} from './shared/utils/liveTranscriptLogic.ts';
import { hasDominantTokenLoop } from './shared/utils/translationGuardrail.ts';
import {
  SonioxLanguageLaneRouter,
  SpokenAudioTurnSequencer,
  SpokenOutputEchoTracker,
  detectEchoOscillation,
  isStrayThirdLanguageNoiseToken,
  resolveOutputLane,
  type SonioxLaneId,
} from './shared/utils/sonioxDuplexLogic.ts';
import {
  SONIOX_TTS_SAMPLE_RATE,
  buildSonioxFastStartConfig,
  resolveSonioxFastSpeakerGender,
} from './shared/utils/sonioxFastLiveLogic.ts';
import { FaceToFacePresetVoiceMatcher } from './shared/utils/sonioxVoiceMatcher.ts';
import {
  SonioxSessionContextTracker,
  applySpeakerMemoryCorrectionsToTranscript,
  buildSonioxLiveStartConfig,
  computeThirdLangRatio,
  isLowConfidenceAutoNoiseFragment,
  isStandaloneHesitationFiller,
  isTruncatedAgentTextPlaybackEnd,
  resolveAgentTextTargetChars,
  resolveLaneAwareTurnLanguages,
  restoreMissingQuestionMark,
  snapAgentTextOffsetGraphemeSafeFloor,
  type AutoTurnCoalesceTuning,
  type CompletedSonioxTurn,
  type SonioxLiveConfigParams,
  type SonioxStreamMessage,
} from './shared/utils/sonioxLiveLogic.ts';
import type {
  ConnectUnifiedLiveBridgeOptions,
  DispatchedLiveTurnTask,
  LiveDevConfigUpdateResult,
  LiveGuardrailEvent,
  LivePlaybackProgressEvent,
  LiveTranslatorHost,
  LiveTurnCompleteMeta,
  LiveTurnLanguagePair,
  LiveTurnTranslator,
  SonioxLiveBridgeController,
} from './liveBridgeTypes.ts';
import { connectGeminiLiveTranslateBridge } from './geminiLiveTranslateBridge.ts';
import { connectGeminiLiveDuplexBridge } from './geminiLiveDuplexBridge.ts';
import { connectGeminiLiveNativeBridge } from './geminiLiveNativeBridge.ts';
import { createGeminiLiveSlotTranslator } from './liveTranslators/geminiLiveSlotTranslator.ts';
import {
  MAX_PENDING_TURNS_PER_LANE,
  createLlmTurnTranslator,
} from './liveTranslators/llmTurnTranslator.ts';
import {
  DEFAULT_LIVE_STT,
  parseLiveStt,
} from './shared/utils/liveSttModels.ts';
import type { LiveSttBackend } from './shared/types/translator.ts';
import {
  connectLiveSttSession,
  resolveGeminiTranscribeLanguageCodes,
} from './liveSttSession.ts';
import { createSonioxDirectTurnTranslator } from './liveTranslators/sonioxDirectTurnTranslator.ts';
import {
  MAX_SONIOX_WS_BUFFERED_BYTES,
  SONIOX_STT_ASR_STALL_TIMEOUT_MS,
  SonioxSttSession,
  resetSonioxSttRegionPreferenceForTests,
} from './sonioxSttSession.ts';
import type { LiveSttSession } from './liveBridgeTypes.ts';
import {
  SonioxTtsWebSocketClient,
  type SonioxRegion,
  type SonioxTtsTimestamps,
} from './sonioxTtsClient.ts';
import {
  SonioxEphemeralVoiceManager,
  resolveDefaultSonioxRegion,
  resolveSonioxVoiceApiBaseUrl,
} from './sonioxVoiceCloneClient.ts';
import { sanitizeClonedVoiceId } from './savedVoicesStore.ts';

export {
  MAX_PENDING_TURNS_PER_LANE,
  MAX_SONIOX_WS_BUFFERED_BYTES,
  SONIOX_STT_ASR_STALL_TIMEOUT_MS,
  resetSonioxSttRegionPreferenceForTests,
};

const PROVISIONAL_EMIT_THROTTLE_MS = 100;
const ECHO_OSCILLATION_RETENTION_MS = 10_000;
const SONIOX_MANUAL_FINALIZE_FALLBACK_MS = 3_000;
const SIMULTANEOUS_ECHO_COOLDOWN_MS = 20_000;
const TURN_ID_RETENTION_LIMIT = 256;
const CANCELLED_AUDIO_TURN_ID_LIMIT = 32;
export const MAX_CLIENT_PROGRESS_SEEN_TURNS = 64;
const STDOUT_ACTIONABLE_LOG_RATE_LIMIT_MS = 2_000;
const RECENT_SPOKEN_OUTPUT_LIMIT = 4;
const POST_PLAYBACK_ECHO_WINDOW_MS = 800;
const BARGE_IN_ECHO_WINDOW_MS = 6_000;
const DEFAULT_TTS_PCM_COALESCE_MAX_WAIT_MS = 60;
const CLEAN_VOICE_MIN_DURATION_MS = 700;
const CLEAN_VOICE_MIN_CONFIDENCE = 0.65;
const GEMINI_CUSTOM_VOCABULARY_LIMIT = 1_000;
const FACE_TO_FACE_TH_SLOT: FaceToFaceVoiceSlot = 'f2f-th';
const FACE_TO_FACE_PARTNER_SLOT: FaceToFaceVoiceSlot = 'f2f-partner';
const GEMINI_MENTION_RE = /GEMINI_API_KEY|\bGemini\b/i;
function faceToFaceSlotForSourceLang(
  sourceLang: LanguageCode
): FaceToFaceVoiceSlot {
  return sourceLang === 'th' ? FACE_TO_FACE_TH_SLOT : FACE_TO_FACE_PARTNER_SLOT;
}

function buildGeminiCustomVocabulary(terms: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const customVocabulary: string[] = [];
  for (const term of terms) {
    const clean = typeof term === 'string' ? term.trim() : '';
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    customVocabulary.push(clean);
    if (customVocabulary.length >= GEMINI_CUSTOM_VOCABULARY_LIMIT) break;
  }
  return customVocabulary;
}

interface TurnCharTimestampStreamState {
  streamId?: string;
  streamStartCharIndex: number;
  streamOffsetMs: number;
  rawStartTimesMs: number[];
  streamEndMs: number;
}

function isTimestampPrefixExtension(
  previous: ReadonlyArray<number>,
  next: ReadonlyArray<number>
): boolean {
  if (next.length < previous.length) return false;
  for (let i = 0; i < previous.length; i++) {
    if (Math.abs(next[i]! - previous[i]!) > 1e-6) return false;
  }
  return true;
}

function resolvePlayedCharacterCount(
  text: string,
  event: LivePlaybackProgressEvent,
  sentChars: number
): number {
  if (
    typeof event.characterIndex === 'number' &&
    Number.isFinite(event.characterIndex)
  ) {
    return Math.max(
      0,
      Math.min(text.length, Math.round(event.characterIndex))
    );
  }
  if (
    typeof event.playedMs === 'number' &&
    Number.isFinite(event.playedMs) &&
    typeof event.durationMs === 'number' &&
    event.durationMs > 0 &&
    text.length > 0
  ) {
    return Math.max(
      0,
      Math.min(
        text.length,
        Math.round((event.playedMs / event.durationMs) * text.length)
      )
    );
  }
  return sentChars;
}

function resolveProviderAuthConfigErrorMessage(
  err: unknown,
  provider: 'gemini' | 'anthropic' | 'openrouter'
): string | null {
  const errMsg =
    err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (provider === 'openrouter') {
    if (GEMINI_MENTION_RE.test(errMsg)) {
      return null;
    }
    if (/OPENROUTER_API_KEY is not configured/i.test(errMsg)) {
      return 'Translation service is not configured on this server (missing OPENROUTER_API_KEY).';
    }
    if (
      /OpenRouter.*(?:credit balance|insufficient.?credits|spend limit|\b402\b)|insufficient.?credits/i.test(
        errMsg
      )
    ) {
      return 'OpenRouter API credit balance or spend limit reached. Please check your OpenRouter billing settings.';
    }
    if (/invalid_request_error/i.test(errMsg)) {
      return null;
    }
    if (
      /OpenRouter.*(?:authentication|permission|\b401\b|\b403\b|rejected|unauthorized|invalid.*(?:api.?key|bearer|token|credentials)|user not found)|OpenRouter API \((?:401|403)\b/i.test(
        errMsg
      )
    ) {
      return 'OpenRouter API access was rejected. Please verify OPENROUTER_API_KEY in Settings > Secrets.';
    }
    return null;
  }
  if (provider === 'anthropic') {
    if (GEMINI_MENTION_RE.test(errMsg)) {
      return null;
    }
    if (/ANTHROPIC_API_KEY is not configured/i.test(errMsg)) {
      return 'Translation service is not configured on this server (missing ANTHROPIC_API_KEY).';
    }
    if (/credit balance|spend limit/i.test(errMsg)) {
      return 'Anthropic API credit balance or spend limit reached. Please check your Anthropic billing settings.';
    }
    if (/invalid_request_error/i.test(errMsg)) {
      return null;
    }
    if (
      /Anthropic.*(?:authentication_error|permission_error|\b401\b|\b403\b|rejected|unauthorized|invalid.*(?:api.?key|x-api-key|bearer|token|credentials))|authentication_error|permission_error|invalid.*(?:x-api-key|bearer)/i.test(
        errMsg
      )
    ) {
      return 'Anthropic API access was rejected. Please verify ANTHROPIC_API_KEY in Settings > Secrets.';
    }
    return null;
  }

  if (/GEMINI_API_KEY is not configured/i.test(errMsg)) {
    return 'Translation service is not configured on this server (missing GEMINI_API_KEY).';
  }
  if (/API_KEY_INVALID|PERMISSION_DENIED|\b401\b|\b403\b/i.test(errMsg)) {
    return 'Gemini API access was rejected. Please verify GEMINI_API_KEY in Settings > Secrets.';
  }
  return null;
}

export type UnifiedLiveBridgeOptions = ConnectUnifiedLiveBridgeOptions & {
  /**
   * Negotiated `binaryAudio=1` client capability. When true the bridge accepts
   * KPA1 raw PCM16LE binary audio frames in addition to v1 JSON base64 audio.
   * Defaults to false so existing JSON framing is unchanged.
   */
  binaryAudio?: boolean;
  /** Optional echo-cooldown override for deterministic tests. */
  simultaneousEchoCooldownMs?: number;
};

export interface LiveBinaryAudioCapability {
  readonly protocol: 'kpa1';
  readonly version: number;
  readonly versions?: readonly number[];
  readonly negotiated: boolean;
  readonly sampleRate: 8000 | 16000;
  readonly frameHeaderBytes: number;
  readonly maxFrameBytes: number;
  readonly maxPayloadBytes: number;
  readonly maxBase64Chars: number;
}

export type LiveBinaryAudioRejectionReason =
  | 'not_negotiated'
  | 'closed'
  | 'rate_limited'
  | 'sample_rate_mismatch'
  | LiveBinaryAudioFrameParseRejectionReason;

export type LiveBinaryAudioIngestResult =
  | {
      accepted: true;
      version?: 1 | 2;
      payloadBytes: number;
      sampleRate: number;
      sequence: number;
      telemetry?: LiveBinaryAudioFrameTelemetry;
    }
  | {
      accepted: false;
      reason: LiveBinaryAudioRejectionReason;
      retryAfterMs?: number;
    };

export interface UnifiedLiveBridgeController
  extends SonioxLiveBridgeController {
  /** True only when binary audio framing was negotiated for this session. */
  readonly binaryAudio?: boolean;
  /** Additive capability metadata surfaced on the bridge result / ready frame. */
  readonly binaryAudioCapability?: LiveBinaryAudioCapability;
  /**
   * Ingests one client binary frame. Malformed/oversized/unnegotiated frames
   * are rejected before any upstream STT send occurs.
   */
  sendBinaryAudioFrame?: (
    frame: LiveBinaryAudioFrameInput
  ) => LiveBinaryAudioIngestResult;
}

type LiveBinaryAudioControllerSurface = SonioxLiveBridgeController & {
  readonly binaryAudio: boolean;
  readonly binaryAudioCapability: LiveBinaryAudioCapability;
  sendBinaryAudioFrame: (frame: LiveBinaryAudioFrameInput) => LiveBinaryAudioIngestResult;
};

export const MAX_LIVE_BINARY_AUDIO_FRAMES_PER_SECOND = 250;
const LIVE_BINARY_AUDIO_RATE_WINDOW_MS = 1_000;

function createLiveBinaryAudioCapability(
  negotiated: boolean,
  sampleRate: 8000 | 16000
): LiveBinaryAudioCapability {
  return {
    protocol: 'kpa1',
    version: LIVE_BINARY_AUDIO_VERSION,
    versions: LIVE_BINARY_AUDIO_SUPPORTED_VERSIONS,
    negotiated,
    sampleRate,
    frameHeaderBytes: LIVE_BINARY_AUDIO_HEADER_BYTES,
    maxFrameBytes: MAX_LIVE_BINARY_AUDIO_FRAME_BYTES,
    maxPayloadBytes: MAX_LIVE_WS_BINARY_AUDIO_BYTES,
    maxBase64Chars: MAX_LIVE_WS_BASE64_AUDIO_CHARS,
  };
}

export function attachBinaryAudioSupport<T extends SonioxLiveBridgeController>(
  controller: T,
  params: {
    binaryAudio: boolean;
    sampleRate: 8000 | 16000;
    isClosed: () => boolean;
  }
): T & LiveBinaryAudioControllerSurface {
  const binaryAudioCapability = createLiveBinaryAudioCapability(
    params.binaryAudio,
    params.sampleRate
  );
  const frameRateLimiter = new SlidingWindowRateLimiter({
    maxRequests: MAX_LIVE_BINARY_AUDIO_FRAMES_PER_SECOND,
    windowMs: LIVE_BINARY_AUDIO_RATE_WINDOW_MS,
    maxKeys: 4,
  });
  let locallyClosed = false;
  const originalClose = controller.close.bind(controller);
  const sendBinaryAudioFrame = (
    data: LiveBinaryAudioFrameInput
  ): LiveBinaryAudioIngestResult => {
    if (!params.binaryAudio) {
      return { accepted: false, reason: 'not_negotiated' };
    }
    if (locallyClosed || params.isClosed()) {
      return { accepted: false, reason: 'closed' };
    }
    const parsed = parseLiveBinaryAudioFrame(data);
    if (!parsed.ok) {
      return { accepted: false, reason: parsed.reason };
    }
    if (parsed.sampleRate !== params.sampleRate) {
      return { accepted: false, reason: 'sample_rate_mismatch' };
    }
    const verdict = frameRateLimiter.check('session');
    if (!verdict.allowed) {
      return {
        accepted: false,
        reason: 'rate_limited',
        retryAfterMs: verdict.retryAfterMs,
      };
    }
    // Prefer the zero-copy PCM16 path when the underlying controller supports it
    // (Soniox spine). Delegated Gemini bridges only implement sendAudioBase64.
    if (typeof controller.sendAudioBuffer === 'function') {
      controller.sendAudioBuffer(parsed.pcm, parsed.telemetry);
    } else if (typeof controller.sendAudioPcm16 === 'function') {
      controller.sendAudioPcm16(parsed.pcm, parsed.telemetry);
    } else {
      controller.sendAudioBase64(parsed.pcm.toString('base64'));
    }
    return {
      accepted: true,
      version: parsed.version,
      payloadBytes: parsed.payloadBytes,
      sampleRate: parsed.sampleRate,
      sequence: parsed.sequence,
      ...(parsed.telemetry ? { telemetry: parsed.telemetry } : {}),
    };
  };
  return Object.assign(controller, {
    binaryAudio: params.binaryAudio,
    binaryAudioCapability,
    sendBinaryAudioFrame,
    close: () => {
      if (locallyClosed) return;
      locallyClosed = true;
      originalClose();
    },
  });
}

export function alignUncertainSpans(
  text: string,
  spans?: UncertainSpan[]
): UncertainSpan[] | undefined {
  if (!text || !Array.isArray(spans) || spans.length === 0) return undefined;

  const candidates = spans
    .filter(
      (s): s is UncertainSpan =>
        Boolean(s) &&
        typeof s.start === 'number' &&
        typeof s.end === 'number' &&
        Number.isInteger(s.start) &&
        Number.isInteger(s.end) &&
        s.start >= 0 &&
        s.end > s.start &&
        typeof s.text === 'string' &&
        s.text.length > 0
    )
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (candidates.length === 0) return undefined;

  const findNearestMatch = (
    needle: string,
    targetStart: number,
    minStart: number
  ): number => {
    if (!needle || minStart > text.length - needle.length) return -1;
    let bestIdx = -1;
    let bestDist = Number.POSITIVE_INFINITY;
    let searchFrom = Math.max(0, minStart);
    while (searchFrom <= text.length - needle.length) {
      const idx = text.indexOf(needle, searchFrom);
      if (idx < 0) break;
      const dist = Math.abs(idx - targetStart);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = idx;
      }
      if (idx >= targetStart && dist > bestDist) {
        break;
      }
      searchFrom = idx + 1;
    }
    return bestIdx;
  };

  const aligned: UncertainSpan[] = [];
  let cursor = 0;

  for (const span of candidates) {
    if (
      span.start >= cursor &&
      span.end <= text.length &&
      text.slice(span.start, span.end) === span.text
    ) {
      aligned.push({ ...span });
      cursor = span.end;
      continue;
    }

    const exactIdx = findNearestMatch(span.text, span.start, cursor);
    if (exactIdx >= 0) {
      const relocatedEnd = exactIdx + span.text.length;
      aligned.push({
        ...span,
        start: exactIdx,
        end: relocatedEnd,
      });
      cursor = relocatedEnd;
      continue;
    }

    // Handle `restoreMissingQuestionMark` changing a trailing `.` to `?` on a final uncertain token
    if (
      span.text.endsWith('.') &&
      !span.text.endsWith('..') &&
      span.text.length > 1
    ) {
      const baseText = span.text.slice(0, -1).trimEnd();
      if (baseText.length > 0) {
        const qIdx = findNearestMatch(`${baseText}?`, span.start, cursor);
        if (qIdx >= 0) {
          const relocatedEnd = qIdx + baseText.length;
          aligned.push({
            ...span,
            start: qIdx,
            end: relocatedEnd,
            text: baseText,
          });
          cursor = relocatedEnd;
          continue;
        }
      }
    }

    // Handle `cleanLiveTranscript` collapsing internal spaces before punctuation inside the span
    const cleanedNeedle = cleanLiveTranscript(span.text);
    if (!cleanedNeedle || cleanedNeedle === span.text) continue;
    const cleanedIdx = findNearestMatch(cleanedNeedle, span.start, cursor);
    if (cleanedIdx < 0) continue;
    const relocatedEnd = cleanedIdx + cleanedNeedle.length;
    aligned.push({
      ...span,
      start: cleanedIdx,
      end: relocatedEnd,
      text: cleanedNeedle,
    });
    cursor = relocatedEnd;
  }

  return aligned.length > 0 ? aligned : undefined;
}

function mergeGlossaryIntoSpeakerMemory(
  memory: SpeakerMemory,
  sessionGlossary: string
): SpeakerMemory {
  const glossaryTerms = parseGlossaryTerms(sessionGlossary);
  if (glossaryTerms.length === 0) return memory;
  const seen = new Set(memory.vocabulary.map((v) => v.toLowerCase()));
  const mergedVocab = [...memory.vocabulary];
  for (const term of glossaryTerms) {
    const key = term.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      mergedVocab.push(term);
    }
  }
  return {
    vocabulary: mergedVocab,
    corrections: memory.corrections,
  };
}

function countConfirmedSpeechWordsAndChars(text: string): {
  words: number;
  compactChars: number;
} {
  const cleaned = cleanLiveTranscript(text);
  if (!cleaned) return { words: 0, compactChars: 0 };
  const words = cleaned
    .split(/\s+/)
    .filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  const compactChars = cleaned.replace(/[^\p{L}\p{M}\p{N}]/gu, '').length;
  return { words, compactChars };
}

interface ProvisionalThrottleState {
  turnId: number;
  lane?: SonioxLaneId;
  lastEmitAt: number;
  lastText: string;
  lastSeenFrameSeq: number;
  pendingText?: string;
  pendingLane?: SonioxLaneId;
  timer?: ReturnType<typeof setTimeout>;
}

interface RecentSpokenOutput {
  turnId: number;
  text: string;
  at: number;
  lane?: SonioxLaneId;
}

type CompactTurnTelemetry = Omit<
  LiveTurnTelemetry,
  'dropReason' | 'ttsFirstAudioMs' | 'e2eMs'
> & {
  echoDrop?: boolean;
  guardrail?: string | null;
  sttFinalLagMs?: number;
  sttProcLagMs?: number;
  dropReason?: string | null;
  ttsFirstAudioMs?: number | null;
  e2eMs?: number | null;
};

/**
 * Unified Live bridge backed by a single resilient Soniox `stt-rt-v6` pipeline spine:
 * - `SonioxSttSession` (EU/Global Happy Eyeballs hedging, `SONIOX_WS_URL`, 5s JSON ping,
 *   40s stale-silence close, 12s deaf-ASR stall recycle, silence-gated `memoryUpdate` refresh,
 *   96 KB upstream backpressure guard).
 * - `SonioxLanguageLaneRouter` (full-duplex lanes, `pausePacing`, `splitOnSpeakerChange`,
 *   auto+manual `SpokenOutputEchoTracker`, confirmed-ASR barge-in, `detectEchoOscillation` breaker).
 * - Full input hygiene (`deloopTranscript`, confidence-gated phantoms, short-turn rate bursts,
 *   calibrated low-conf filters, `?` restoration, `<uncertain>` span alignment).
 * - Gathering Mode (`SpeakerPcmRingBuffer`, `GatheringSpeakerRegistry`, `SonioxEphemeralVoiceManager`).
 * - Pluggable translator executors:
 *   - `soniox-direct` -> `SonioxDirectTurnTranslator`
 *   - `gemini-live-1` -> `GeminiLiveSlotTranslator`
 *   - `gemini-4-helium` | `gemini-4-neon` | `claude-haiku-5-5` | `gpt-6-luna-fast` -> `LlmTurnTranslator`
 */
export async function connectUnifiedLiveBridge(
  options: UnifiedLiveBridgeOptions
): Promise<UnifiedLiveBridgeController> {
  const { apiKey, params, isAborted } = options;
  const telemetrySid = options.telemetrySid ?? params.telemetrySid;
  const modelSpec = getLiveModelSpec(parseLiveModel(params.liveModel));
  const binaryAudioRequested = options.binaryAudio === true;
  const requestedInputSampleRate: 8000 | 16000 =
    params.inputSampleRate === 8000 ? 8000 : 16000;
  // Direct gemini live pipelines emit onGuardrailEvent themselves rather than
  // through the unified emitGuardrailEvent helper; count them once here.
  const countedDirectOptions = {
    ...options,
    onGuardrailEvent: (event: LiveGuardrailEvent) => {
      defaultMetricsRegistry.incGuardrailIntervention({
        provider: modelSpec.provider,
        reason: event.reason,
        action: event.action,
      });
      options.onGuardrailEvent?.(event);
    },
  };
  const wrapDirectBridge = <T extends SonioxLiveBridgeController>(
    controller: T
  ): T & LiveBinaryAudioControllerSurface =>
    attachBinaryAudioSupport(controller, {
      binaryAudio: binaryAudioRequested,
      sampleRate: requestedInputSampleRate,
      isClosed: () => isAborted(),
    });

  if (modelSpec.pipeline === 'gemini-live-translate') {
    return wrapDirectBridge(
      await connectGeminiLiveTranslateBridge(countedDirectOptions)
    );
  }
  if (modelSpec.pipeline === 'gemini-live-duplex') {
    return wrapDirectBridge(await connectGeminiLiveDuplexBridge(countedDirectOptions));
  }
  if (modelSpec.pipeline === 'gemini-live-native-full') {
    return wrapDirectBridge(await connectGeminiLiveNativeBridge(countedDirectOptions));
  }
  if (modelSpec.pipeline === 'apple-offline') {
    throw new Error(
      'Apple Offline translation runs on-device and does not open a server live WebSocket.'
    );
  }
  const inputSampleRate: 8000 | 16000 = requestedInputSampleRate;
  const gatheringMode = Boolean(options.gatheringMode ?? params.gatheringMode);
  const requestedStt = parseLiveStt(params.liveStt ?? DEFAULT_LIVE_STT);
  const effectiveStt: LiveSttBackend =
    gatheringMode || !modelSpec.supportsSttSelection
      ? 'soniox-stt-rt-v6'
      : requestedStt;
  const gatheringAutoClone =
    params.turnMode === 'auto' &&
    (options.gatheringAutoClone ?? params.gatheringAutoClone) === true;
  const voiceAutoMatch = Boolean(options.voiceAutoMatch ?? params.voiceAutoMatch);
  const faceToFaceAutoClone =
    !gatheringMode &&
    params.turnMode === 'auto' &&
    gatheringAutoClone &&
    modelSpec.supportsTtsSelection;
  const faceToFaceVoiceAutoMatch =
    !gatheringMode &&
    params.turnMode === 'auto' &&
    voiceAutoMatch &&
    modelSpec.supportsTtsSelection;
  // Persistent saved voices work independently of ephemeral autoClone and apply
  // from turn #1 in Face-to-Face Auto Live.
  const persistentFaceToFaceVoices: Partial<Record<FaceToFaceVoiceSlot, string>> =
    {};
  if (
    !gatheringMode &&
    params.turnMode === 'auto' &&
    modelSpec.supportsTtsSelection
  ) {
    const enVoiceId = sanitizeClonedVoiceId(
      options.enVoiceId ?? params.enVoiceId
    );
    const thVoiceId = sanitizeClonedVoiceId(
      options.thVoiceId ?? params.thVoiceId
    );
    if (enVoiceId) {
      persistentFaceToFaceVoices[FACE_TO_FACE_PARTNER_SLOT] = enVoiceId;
    }
    if (thVoiceId) {
      persistentFaceToFaceVoices[FACE_TO_FACE_TH_SLOT] = thVoiceId;
    }
  }
  const enableSpeakerDiarization =
    gatheringMode || Boolean(params.enableSpeakerDiarization);
  const provisionalThrottleMs =
    options.provisionalThrottleMs ?? PROVISIONAL_EMIT_THROTTLE_MS;
  const simultaneousEchoCooldownMs =
    typeof options.simultaneousEchoCooldownMs === 'number' &&
    Number.isFinite(options.simultaneousEchoCooldownMs) &&
    options.simultaneousEchoCooldownMs > 0
      ? Math.round(options.simultaneousEchoCooldownMs)
      : SIMULTANEOUS_ECHO_COOLDOWN_MS;

  let closed = false;
  let isTextOnly = Boolean(params.textOnly);
  let currentTone: ToneRegister = params.tone;
  let currentEnGender: SpeakerGender = params.enSpeakerGender;
  let currentThGender: SpeakerGender = params.thSpeakerGender;
  let currentSpeakerMemory: SpeakerMemory = params.speakerMemory;
  let currentSessionGlossary: string = params.sessionGlossary ?? '';
  let currentScenePreset: LiveScenePreset = params.scenePreset ?? 'everyday';
  let currentPausePacing: LivePausePacing = params.pausePacing ?? 'normal';
  let currentAmbientNoisy = Boolean(params.ambientNoisy);
  let currentAecActive = true;
  let currentSimultaneousSpeech = Boolean(params.simultaneousSpeech);
  let currentOutputIsolated = Boolean(params.outputIsolated);
  let simultaneousEchoHoldUntilAt = 0;
  let simultaneousEchoResumeTimer: ReturnType<typeof setTimeout> | null = null;
  let currentPartnerProfile: PartnerProfile | undefined = params.partnerProfile;
  let guardrailRejectCount = 0;
  let consecutiveStallRecycles = 0;
  const isSonioxDirectOrPolish =
    modelSpec.pipeline === 'soniox-direct' ||
    modelSpec.pipeline === 'soniox-gemini-polish';
  const isSimultaneousSpeechActive = (now = Date.now()): boolean =>
    currentSimultaneousSpeech &&
    params.turnMode === 'auto' &&
    !isTextOnly &&
    isSonioxDirectOrPolish &&
    (currentAecActive || currentOutputIsolated) &&
    now >= simultaneousEchoHoldUntilAt;
  const agentTextSentCharsByTurn = new Map<number, number>();
  const agentTextLastPlayedCharsByTurn = new Map<number, number>();
  const agentTextLastTextByTurn = new Map<number, string>();
  const agentTextEndedTurns = new Set<number>();
  const turnCharStartTimesMsByTurnId = new Map<number, number[]>();
  const turnCharTimestampStreamStateByTurnId = new Map<
    number,
    TurnCharTimestampStreamState
  >();
  const turnEmittedAudioMsByTurnId = new Map<number, number>();
  const clientPlaybackEndedTurnIds = new Set<number>();
  const clientProgressSeenTurns = new Set<number>();
  const serverCompletedTurnIds = new Set<number>();
  const knownServerTurnIds = new Set<number>();
  const activeServerTurnIds = new Set<number>();
  const actionableLogLastAt = new Map<string, number>();
  const agentTextCleanupTimers = new Map<
    number,
    ReturnType<typeof setTimeout>
  >();

  let devOverrides: Partial<ServerDevConfig> = sanitizeServerDevConfig(
    params.devConfig
  );
  let devConfig: ServerDevConfig = resolveServerDevConfig(devOverrides);
  const initialSessionDevConfig: Readonly<ServerDevConfig> = { ...devConfig };
  const initialSessionDevOverrides: Readonly<Partial<ServerDevConfig>> = {
    ...devOverrides,
  };

  let finalizeTimer: ReturnType<typeof setTimeout> | null = null;
  let awaitingFinalizeAck = false;
  let awaitingFinalizeEmitEmpty = false;
  let clientPlaybackActiveUntilAt = 0;
  let lastPlaybackEndAt = 0;

  let activeSttRegion: SonioxRegion | null = null;
  let sonioxTtsClient: SonioxTtsWebSocketClient | null = null;
  let sttSessionRef: LiveSttSession | null = null;
  const getCurrentSttRegion = (): SonioxRegion | null =>
    sttSessionRef ? sttSessionRef.region : activeSttRegion;

  const contextTracker = new SonioxSessionContextTracker(
    params.recentContext,
    8
  );
  const echoTracker = new SpokenOutputEchoTracker({
    partnerLang: params.partnerLang,
    tailMs: devConfig.echoTailMs,
    dropMinScore: devConfig.echoDropMinScore,
  });

  const emitActionableStdoutLog = (
    key: string,
    message: string,
    minIntervalMs = STDOUT_ACTIONABLE_LOG_RATE_LIMIT_MS
  ): void => {
    const now = Date.now();
    const last = actionableLogLastAt.get(key);
    if (last !== undefined && now - last < minIntervalMs) return;
    actionableLogLastAt.delete(key);
    actionableLogLastAt.set(key, now);
    while (actionableLogLastAt.size > 64) {
      const oldest = actionableLogLastAt.keys().next().value;
      if (oldest === undefined) break;
      actionableLogLastAt.delete(oldest);
    }
    console.info(message);
  };

  const markServerKnownTurn = (turnId: number): void => {
    if (!Number.isFinite(turnId) || turnId <= 0) return;
    knownServerTurnIds.delete(turnId);
    knownServerTurnIds.add(turnId);
    while (knownServerTurnIds.size > TURN_ID_RETENTION_LIMIT) {
      const oldest = knownServerTurnIds.values().next().value;
      if (oldest === undefined) break;
      knownServerTurnIds.delete(oldest);
    }
  };

  const markServerActiveTurn = (turnId: number): void => {
    if (!Number.isFinite(turnId) || turnId <= 0) return;
    activeServerTurnIds.delete(turnId);
    activeServerTurnIds.add(turnId);
    markServerKnownTurn(turnId);
    while (activeServerTurnIds.size > TURN_ID_RETENTION_LIMIT) {
      const oldest = activeServerTurnIds.values().next().value;
      if (oldest === undefined) break;
      activeServerTurnIds.delete(oldest);
    }
  };

  const markServerTurnInactive = (turnId: number): void => {
    activeServerTurnIds.delete(turnId);
    markServerKnownTurn(turnId);
  };

  const trackClientProgressSeenTurn = (turnId: number): void => {
    clientProgressSeenTurns.delete(turnId);
    clientProgressSeenTurns.add(turnId);
    while (clientProgressSeenTurns.size > MAX_CLIENT_PROGRESS_SEEN_TURNS) {
      const oldest = clientProgressSeenTurns.values().next().value;
      if (oldest === undefined) break;
      clientProgressSeenTurns.delete(oldest);
    }
  };

  const resolveUsageSubMode = (
    stored?: Partial<LiveTurnTelemetry>
  ): string => {
    if (stored?.engineSubMode) return stored.engineSubMode;
    if (isSimultaneousSpeechActive()) return 'simultaneous';
    if (modelSpec.pipeline === 'soniox-gemini-polish') return 'register_polished';
    if (modelSpec.pipeline === 'soniox-direct') return 'fast_direct';
    if (modelSpec.pipeline === 'gemini-live-translate') return 'expressive_s2s';
    if (modelSpec.pipeline === 'gemini-live-duplex') return 'full_duplex_beta';
    if (modelSpec.pipeline === 'gemini-live-native') return 'native_voice';
    return 'legacy';
  };
  const polishOutcomeByTurn = new Map<number, PolishOutcome>();
  const guardrailReasonByTurn = new Map<number, string>();
  const clauseSealsByTurn = new Map<number, number>();
  const usageStats: UsageSessionStats = {
    turns: 0,
    emptyTurns: 0,
    droppedTurns: 0,
    rescuedTurns: 0,
    polishedTurns: 0,
    trivialSkips: 0,
    sttRotations: 0,
    sttReconnects: 0,
    echoDrops: 0,
    ttsFallbacks: 0,
    aecFlips: 0,
    clauseSeals: 0,
    gatheringSpeakers: 0,
    gatheringClones: 0,
    gatheringCloneFails: 0,
    voiceOutputToggles: 0,
    sttLangHist: {},
    dropBreakdown: {},
    sttProcLagMsMax: 0,
    ttsReconnects: 0,
    agentTextSafetyFires: 0,
    strayNoiseTokens: 0,
  };

  const noteSttProcLag = (): number => {
    const rawProcessingLag =
      sttSessionRef?.getCurrentProcessingLagMs?.() ??
      sttSessionRef?.getCurrentSttLagMs?.() ??
      0;
    const processingLag = Number.isFinite(rawProcessingLag)
      ? Math.max(0, Math.round(rawProcessingLag))
      : 0;
    if (processingLag > 0) {
      usageStats.sttProcLagMsMax = Math.max(
        usageStats.sttProcLagMsMax ?? 0,
        processingLag
      );
    }
    return processingLag;
  };

  const laneTtsFirstAudioBarrier = new Map<LanguageCode, Promise<void>>();
  const turnSourceLangById = new Map<number, LanguageCode>();
  const turnTargetLangById = new Map<number, LanguageCode>();
  const turnMetaById = new Map<number, LiveTurnCompleteMeta>();
  const turnTelemetryById = new Map<number, Partial<LiveTurnTelemetry>>();
  const turnOutputTextById = new Map<number, string>();
  const committedInputTextByTurnId = new Map<number, string>();
  const inputLoopTriggeredTurnIds = new Set<number>();
  const earlyCompletedInputLoopTurnIds = new Set<number>();
  const notedRepetitionLoopTurnIds = new Set<number>();
  const recentRepetitionLoopTimestamps: number[] = [];
  const bargeInEmittedForTurnIds = new Set<number>();
  const provisionalStateByKey = new Map<string, ProvisionalThrottleState>();
  let provisionalFrameSeq = 0;
  const cancelledAudioTurnIds = new Set<number>();
  const recentSpokenOutputs: RecentSpokenOutput[] = [];
  const echoDroppedTurnIds = new Set<number>();
  let lastStickyFinalizedTurn: {
    normText: string;
    atMs: number;
    avgConfidence: number | undefined;
  } | null = null;

  const buildCoalesceTuning = (
    overrides: Partial<ServerDevConfig>,
    resolved: ServerDevConfig
  ): AutoTurnCoalesceTuning => ({
    ...(overrides.coalesceMaxMerges !== undefined
      ? { maxMerges: resolved.coalesceMaxMerges }
      : {}),
    ...(overrides.coalesceConnectorMs !== undefined
      ? { connectorMs: resolved.coalesceConnectorMs }
      : {}),
    ...(overrides.coalesceNumberMs !== undefined
      ? { numberMs: resolved.coalesceNumberMs }
      : {}),
    ...(overrides.coalesceBilingualGraceMs !== undefined
      ? { bilingualGraceMs: resolved.coalesceBilingualGraceMs }
      : {}),
  });

  const defaultSplitOnSpeakerChange =
    gatheringMode && params.turnMode === 'auto';

  const resolveSplitOnSpeakerChange = (
    cfg: ServerDevConfig
  ): { enabled: boolean; allLanes: boolean } => {
    if (cfg.splitOnSpeakerChange === 'on') {
      return { enabled: true, allLanes: true };
    }
    if (cfg.splitOnSpeakerChange === 'off') {
      return { enabled: false, allLanes: false };
    }
    return { enabled: defaultSplitOnSpeakerChange, allLanes: gatheringMode };
  };

  const resolveDevVoiceForTargetLang = (targetLang: LanguageCode): string =>
    targetLang === 'th'
      ? devConfig.ttsVoiceEnToTh
      : devConfig.ttsVoiceThToPartner;

  const resolveGeminiVoiceOverride = (
    targetLang: LanguageCode
  ): GeminiTtsVoice | undefined => {
    const raw = resolveDevVoiceForTargetLang(targetLang);
    return raw !== 'auto' && isGeminiTtsVoice(raw) ? raw : undefined;
  };

  const resolveSonioxVoiceOverride = (
    targetLang: LanguageCode
  ): SonioxTtsVoice | undefined => {
    const raw = resolveDevVoiceForTargetLang(targetLang);
    return raw !== 'auto' && isSonioxTtsVoice(raw) ? raw : undefined;
  };

  const effectiveMaxClonedSpeakers =
    devOverrides.maxClonedSpeakers !== undefined
      ? devConfig.maxClonedSpeakers
      : options.voiceCloneClientOptions?.maxClones;

  const pcmRingBuffer =
    gatheringMode || faceToFaceAutoClone || faceToFaceVoiceAutoMatch
      ? new SpeakerPcmRingBuffer({
          maxDurationMs: GATHERING_RING_BUFFER_DEFAULT_MS,
          sampleRate: inputSampleRate,
        })
      : null;
  const hasCleanVoiceWindow = (
    turn: CompletedSonioxTurn
  ): turn is CompletedSonioxTurn &
    Required<
      Pick<CompletedSonioxTurn, 'turnStartMs' | 'turnEndMs' | 'durationMs'>
    > =>
    pcmRingBuffer !== null &&
    typeof turn.turnStartMs === 'number' &&
    typeof turn.turnEndMs === 'number' &&
    typeof turn.durationMs === 'number' &&
    turn.durationMs >= CLEAN_VOICE_MIN_DURATION_MS &&
    (turn.avgConfidence ?? 1) >= CLEAN_VOICE_MIN_CONFIDENCE;
  const speakerRegistry = gatheringMode
    ? new GatheringSpeakerRegistry({
        ...(effectiveMaxClonedSpeakers !== undefined
          ? { maxClonedSpeakers: effectiveMaxClonedSpeakers }
          : {}),
        cloneMinSpeechMs: devConfig.cloneMinSpeechMs,
        voiceAutoMatch,
        partnerLang: params.partnerLang,
      })
    : null;
  const faceToFaceVoiceTracker = faceToFaceAutoClone
    ? new FaceToFaceVoiceCloneTracker({
        cloneMinSpeechMs: devConfig.cloneMinSpeechMs,
      })
    : null;
  const faceToFacePresetMatcher = faceToFaceVoiceAutoMatch
    ? new FaceToFacePresetVoiceMatcher()
    : null;
  const gatheringSessionTag = `${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  let voiceManager: SonioxEphemeralVoiceManager | null = null;

  const emitHealthEvent = (event: LiveHealthEvent) => {
    if (closed || isAborted()) return;
    if (event.code === 'tts_fallback') {
      usageStats.ttsFallbacks += 1;
    }
    let emittedEvent: LiveHealthEvent = event;
    if (event.code === 'asr_stall') {
      const rawDetail = typeof event.detail === 'string' ? event.detail : '';
      const causeMatch = rawDetail.match(/cause=([a-z0-9_-]+)/i);
      const cause =
        causeMatch?.[1] ??
        (/sttLagMs=/.test(rawDetail)
          ? 'proc_lag_stall'
          : 'deaf_asr_no_accepted_tokens');
      emitActionableStdoutLog(
        `asr_stall:${cause}`,
        `[UnifiedLiveBridge] asr_stall sid=${telemetrySid ?? 'unknown'} cause=${cause}`
      );
      consecutiveStallRecycles += 1;
      const stallCount = consecutiveStallRecycles;
      if (stallCount >= 2) {
        if (simultaneousEchoResumeTimer) {
          clearTimeout(simultaneousEchoResumeTimer);
          simultaneousEchoResumeTimer = null;
        }
        simultaneousEchoHoldUntilAt = 0;
        echoTracker.reset();
        for (const cancelledId of audioSequencer.cancelAll()) {
          cancelledAudioTurnIds.add(cancelledId);
        }
        sonioxTtsClient?.cancelAll();
        settleAllAgentTextTurns();
      }
      const stallDetail = `consecutiveStalls=${stallCount}`;
      const existingDetail =
        typeof event.detail === 'string' ? event.detail : '';
      const hasConsecutiveStalls =
        /(?:^|\s)consecutiveStalls=\d+(?=\s|$)/.test(existingDetail);
      const detail = hasConsecutiveStalls
        ? existingDetail
        : existingDetail.length > 0
          ? `${existingDetail} ${stallDetail}`
          : stallDetail;
      emittedEvent = { ...event, detail };
    }
    options.onHealthEvent?.({
      ...emittedEvent,
      atMs: emittedEvent.atMs ?? Date.now(),
    });
  };

  const emitGuardrailEvent = (event: LiveGuardrailEvent) => {
    if (closed || isAborted()) return;
    guardrailRejectCount += 1;
    const emitted: LiveGuardrailEvent = {
      ...event,
      atMs: event.atMs ?? Date.now(),
    };
    defaultMetricsRegistry.incGuardrailIntervention({
      provider: modelSpec.provider,
      reason: emitted.reason,
      action: emitted.action,
    });
    const safeReason = emitted.reason
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'unknown';
    const safeAction = emitted.action.replace(/[^a-z0-9_-]+/gi, '_') || 'unknown';
    emitActionableStdoutLog(
      `guardrail:${safeReason}:${safeAction}`,
      `[UnifiedLiveBridge] guardrail_event sid=${telemetrySid ?? 'unknown'} turnId=${
        typeof emitted.turnId === 'number' ? emitted.turnId : 'none'
      } reason=${safeReason} action=${safeAction}`
    );
    if (typeof emitted.turnId === 'number') {
      guardrailReasonByTurn.set(emitted.turnId, emitted.reason);
      attachTurnTelemetry(emitted.turnId, {
        guardrailRejectCount,
      });
    }
    if (
      emitted.action === 'rejected' ||
      emitted.reason === 'repetition_loop'
    ) {
      sttSessionRef?.requestFreshRotation?.('loop_recovery');
    }
    options.onGuardrailEvent?.(emitted);
    emitHealthEvent({
      code: 'guardrail_reject',
      severity: 'info',
      message: 'Withheld a translation that failed safety validation.',
      detail: `${emitted.reason}${emitted.detail ? `:${emitted.detail}` : ''}`,
    });
  };

  const sendAgentText = (text: string, endOfSegment: boolean): boolean => {
    if (currentOutputIsolated) {
      // AirPods / wired headphones cannot leak playback acoustically into the
      // mic, so never open a new agent_text echo-suppression segment. Only
      // allow closing an already-open turn (with end_of_segment=true) that was
      // started before outputIsolated flipped on.
      if (!endOfSegment) return false;
      const hasOpenTurn = Array.from(agentTextSentCharsByTurn.keys()).some(
        (id) => !agentTextEndedTurns.has(id)
      );
      if (!hasOpenTurn) return false;
    }
    return sttSessionRef?.sendAgentText?.(text, endOfSegment) ?? false;
  };

  const accumulateTurnCharStartTimes = (
    turnId: number,
    timestamps?: SonioxTtsTimestamps
  ): void => {
    if (
      !timestamps ||
      !Array.isArray(timestamps.characterStartTimesSeconds) ||
      timestamps.characterStartTimesSeconds.length === 0
    ) {
      return;
    }
    const rawStartsMs = timestamps.characterStartTimesSeconds.map((seconds) =>
      typeof seconds === 'number' && Number.isFinite(seconds)
        ? Math.max(0, seconds * 1000)
        : 0
    );
    const rawEndsMs = Array.isArray(timestamps.characterEndTimesSeconds)
      ? timestamps.characterEndTimesSeconds.map((seconds) =>
          typeof seconds === 'number' && Number.isFinite(seconds)
            ? Math.max(0, seconds * 1000)
            : 0
        )
      : [];
    let relativeEndMs = rawStartsMs[rawStartsMs.length - 1] ?? 0;
    for (const startMs of rawStartsMs) {
      if (startMs > relativeEndMs) relativeEndMs = startMs;
    }
    for (const endMs of rawEndsMs) {
      if (endMs > relativeEndMs) relativeEndMs = endMs;
    }

    const flat = turnCharStartTimesMsByTurnId.get(turnId) ?? [];
    const prevState = turnCharTimestampStreamStateByTurnId.get(turnId);
    const incomingStreamId =
      typeof timestamps.streamId === 'string' && timestamps.streamId.length > 0
        ? timestamps.streamId
        : undefined;
    const isSameStream =
      prevState !== undefined &&
      (incomingStreamId !== undefined && prevState.streamId !== undefined
        ? prevState.streamId === incomingStreamId
        : isTimestampPrefixExtension(prevState.rawStartTimesMs, rawStartsMs));
    if (isSameStream) {
      // Same TTS stream: Soniox resends the cumulative timestamp array on each
      // audio flush, so replace this stream's suffix without duplicating.
      flat.length = Math.min(flat.length, prevState.streamStartCharIndex);
      for (let i = 0; i < rawStartsMs.length; i++) {
        flat[prevState.streamStartCharIndex + i] =
          rawStartsMs[i]! + prevState.streamOffsetMs;
      }
      turnCharStartTimesMsByTurnId.set(turnId, flat);
      turnCharTimestampStreamStateByTurnId.set(turnId, {
        ...prevState,
        streamId: incomingStreamId ?? prevState.streamId,
        rawStartTimesMs: rawStartsMs,
        streamEndMs: prevState.streamOffsetMs + relativeEndMs,
      });
      return;
    }

    // New TTS stream for this turn (e.g. a continuation clause in Simultaneous
    // Speech): offset its relative timestamps after the previous stream's end
    // (or accumulated emitted audio duration if an intermediate stream had no timestamps).
    const baseCharIndex = prevState
      ? Math.max(
          prevState.streamStartCharIndex + prevState.rawStartTimesMs.length,
          flat.length
        )
      : flat.length;
    const emittedAudioMs = turnEmittedAudioMsByTurnId.get(turnId) ?? 0;
    const streamOffsetMs = prevState
      ? Math.max(prevState.streamEndMs, emittedAudioMs)
      : emittedAudioMs;
    for (let i = 0; i < rawStartsMs.length; i++) {
      flat[baseCharIndex + i] = rawStartsMs[i]! + streamOffsetMs;
    }
    turnCharStartTimesMsByTurnId.set(turnId, flat);
    turnCharTimestampStreamStateByTurnId.set(turnId, {
      streamId: incomingStreamId,
      streamStartCharIndex: baseCharIndex,
      streamOffsetMs,
      rawStartTimesMs: rawStartsMs,
      streamEndMs: streamOffsetMs + relativeEndMs,
    });
  };

  const clearAgentTextTimer = (turnId: number): void => {
    const timer = agentTextCleanupTimers.get(turnId);
    if (timer) {
      clearTimeout(timer);
      agentTextCleanupTimers.delete(turnId);
    }
  };

  const clearAllAgentTextCleanupTimers = (): void => {
    for (const timer of agentTextCleanupTimers.values()) {
      clearTimeout(timer);
    }
    agentTextCleanupTimers.clear();
  };

  const clearAllAgentTextState = (): void => {
    clearAllAgentTextCleanupTimers();
    agentTextSentCharsByTurn.clear();
    agentTextLastPlayedCharsByTurn.clear();
    agentTextLastTextByTurn.clear();
    turnCharStartTimesMsByTurnId.clear();
    turnCharTimestampStreamStateByTurnId.clear();
    turnEmittedAudioMsByTurnId.clear();
    clientPlaybackEndedTurnIds.clear();
    clientProgressSeenTurns.clear();
  };

  const markAgentTextEnded = (turnId: number): void => {
    agentTextEndedTurns.delete(turnId);
    agentTextEndedTurns.add(turnId);
    while (agentTextEndedTurns.size > TURN_ID_RETENTION_LIMIT) {
      const oldest = agentTextEndedTurns.values().next().value;
      if (oldest === undefined) break;
      agentTextEndedTurns.delete(oldest);
    }
  };

  const hasOtherOpenAgentTextTurn = (turnId?: number): boolean => {
    for (const [id] of agentTextSentCharsByTurn.entries()) {
      if (id === turnId) continue;
      if (!agentTextEndedTurns.has(id)) return true;
    }
    return false;
  };

  const clearAgentTextTurnMaps = (turnId: number): void => {
    agentTextLastPlayedCharsByTurn.delete(turnId);
    agentTextLastTextByTurn.delete(turnId);
    turnCharStartTimesMsByTurnId.delete(turnId);
    turnCharTimestampStreamStateByTurnId.delete(turnId);
    turnEmittedAudioMsByTurnId.delete(turnId);
    clientPlaybackEndedTurnIds.delete(turnId);
    clientProgressSeenTurns.delete(turnId);
    serverCompletedTurnIds.delete(turnId);
    turnOutputTextById.delete(turnId);
  };

  const settleAllAgentTextTurns = (): void => {
    const openIds = Array.from(agentTextSentCharsByTurn.keys()).filter(
      (id) => !agentTextEndedTurns.has(id)
    );
    if (openIds.length > 0) {
      sendAgentText('', true);
    }
    for (const id of openIds) {
      clearAgentTextTimer(id);
      markAgentTextEnded(id);
      clearAgentTextTurnMaps(id);
    }
    clearAllAgentTextCleanupTimers();
    agentTextSentCharsByTurn.clear();
    agentTextLastPlayedCharsByTurn.clear();
    agentTextLastTextByTurn.clear();
    turnCharStartTimesMsByTurnId.clear();
    turnCharTimestampStreamStateByTurnId.clear();
    turnEmittedAudioMsByTurnId.clear();
    clientPlaybackEndedTurnIds.clear();
    clientProgressSeenTurns.clear();
  };

  const closeAgentTextTurnWithFlush = (
    turnId: number,
    closeChars: number,
    textOverride?: string
  ): void => {
    clearAgentTextTimer(turnId);
    const text =
      typeof textOverride === 'string' && textOverride.length > 0
        ? textOverride
        : turnOutputTextById.get(turnId) ??
          agentTextLastTextByTurn.get(turnId) ??
          '';
    const sentChars = agentTextSentCharsByTurn.get(turnId) ?? 0;
    const hasOpenSegment =
      agentTextSentCharsByTurn.has(turnId) &&
      !agentTextEndedTurns.has(turnId);
    const anotherTurnStillOpen = hasOtherOpenAgentTextTurn(turnId);
    const clampedCloseChars = snapAgentTextOffsetGraphemeSafeFloor(
      text,
      closeChars
    );
    const flushText =
      text.length > 0 && clampedCloseChars > sentChars
        ? text.slice(sentChars, clampedCloseChars)
        : '';
    if (hasOpenSegment) {
      if (!anotherTurnStillOpen) {
        // Closing the last open turn: flush ONLY played/complete unsent text
        // together with end_of_segment=true; unplayed future words are dropped.
        sendAgentText(flushText, true);
      } else if (flushText) {
        sendAgentText(flushText, false);
      }
    } else if (flushText) {
      sendAgentText(flushText, !anotherTurnStillOpen);
    }
    agentTextSentCharsByTurn.delete(turnId);
    // Always mark the closed/cancelled turn ended so late playback_progress
    // frames can never reopen maps or emit stale text after cancellation.
    markAgentTextEnded(turnId);
    clearAgentTextTurnMaps(turnId);
  };

  const finishAgentTextTurn = (
    turnId: number,
    sendEndIfOpen = true
  ): void => {
    clearAgentTextTimer(turnId);
    const hasOpenSegment =
      agentTextSentCharsByTurn.has(turnId) &&
      !agentTextEndedTurns.has(turnId);
    const anotherTurnStillOpen = hasOtherOpenAgentTextTurn(turnId);
    if (sendEndIfOpen && hasOpenSegment) {
      // Ref-count open turns: close the shared agent_text segment only when no
      // other turn still has open playback.
      if (!anotherTurnStillOpen) {
        sendAgentText('', true);
      }
      markAgentTextEnded(turnId);
    } else if (hasOpenSegment) {
      markAgentTextEnded(turnId);
    }
    agentTextSentCharsByTurn.delete(turnId);
    clearAgentTextTurnMaps(turnId);
  };

  const scheduleAgentTextSafetyEnd = (turnId: number): void => {
    if (agentTextCleanupTimers.has(turnId)) return;
    const now = Date.now();
    const playbackDeadline = Math.max(clientPlaybackActiveUntilAt, now + 1000);
    const delayMs = Math.max(1000, playbackDeadline - now + 2000);
    const timer = setTimeout(() => {
      agentTextCleanupTimers.delete(turnId);
      if (closed || isAborted()) return;
      usageStats.agentTextSafetyFires = (usageStats.agentTextSafetyFires ?? 0) + 1;
      finishAgentTextTurn(turnId, true);
    }, delayMs);
    timer.unref?.();
    agentTextCleanupTimers.set(turnId, timer);
  };

  const clientPlaybackSeenForKnownTurn = (turnId: number): boolean =>
    clientProgressSeenTurns.has(turnId) ||
    clientPlaybackEndedTurnIds.has(turnId) ||
    audioSequencer.speakingTurnId === turnId ||
    audioSequencer.isTurnKnown(turnId);

  const isKnownServerTurnId = (turnId: number): boolean =>
    knownServerTurnIds.has(turnId) ||
    serverCompletedTurnIds.has(turnId) ||
    turnSourceLangById.has(turnId) ||
    turnTargetLangById.has(turnId) ||
    turnMetaById.has(turnId) ||
    turnTelemetryById.has(turnId) ||
    turnOutputTextById.has(turnId) ||
    committedInputTextByTurnId.has(turnId) ||
    agentTextSentCharsByTurn.has(turnId) ||
    clientPlaybackSeenForKnownTurn(turnId);

  const hasServerTurnKnowledge = (): boolean =>
    knownServerTurnIds.size > 0 ||
    serverCompletedTurnIds.size > 0 ||
    turnSourceLangById.size > 0 ||
    turnTargetLangById.size > 0 ||
    turnMetaById.size > 0 ||
    turnTelemetryById.size > 0 ||
    turnOutputTextById.size > 0 ||
    committedInputTextByTurnId.size > 0;

  const countOpenStreamingAgentTextTurns = (): number => {
    let count = 0;
    for (const id of agentTextSentCharsByTurn.keys()) {
      if (!agentTextEndedTurns.has(id) && !serverCompletedTurnIds.has(id)) {
        count += 1;
      }
    }
    return count;
  };

  const hasActiveStreamingOrQueuedTurns = (): boolean =>
    activeServerTurnIds.size > 0 ||
    audioSequencer.speakingTurnId !== null ||
    audioSequencer.hasQueuedAudio() ||
    countOpenStreamingAgentTextTurns() > 1;

  const handlePlaybackProgress = (event: LivePlaybackProgressEvent): void => {
    if (closed || isAborted()) return;
    const explicitTurnId =
      typeof event.turnId === 'number' && event.turnId > 0
        ? event.turnId
        : undefined;
    const turnId = explicitTurnId ?? audioSequencer.speakingTurnId ?? undefined;
    if (turnId === undefined) {
      if (event.audioEnded) {
        lastPlaybackEndAt = Date.now();
        // A turn-less ended frame must not close unrelated newer simultaneous
        // turns that are still streaming or queued for playback.
        if (!hasActiveStreamingOrQueuedTurns()) {
          settleAllAgentTextTurns();
        }
      }
      return;
    }
    if (agentTextEndedTurns.has(turnId)) return;
    if (!isKnownServerTurnId(turnId)) {
      // Validate client-reported turn IDs against server-known active/recent
      // turns. Legacy/direct clients that report output text before any server
      // turn state exists remain supported; unknown IDs are otherwise ignored.
      const legacyClientOnlyProgress =
        explicitTurnId !== undefined &&
        explicitTurnId <= 16 &&
        !hasServerTurnKnowledge() &&
        typeof event.text === 'string' &&
        event.text.length > 0;
      if (!legacyClientOnlyProgress) {
        return;
      }
    }
    if (!event.audioEnded) {
      trackClientProgressSeenTurn(turnId);
      clientPlaybackEndedTurnIds.delete(turnId);
    }
    const authoritativeServerText = turnOutputTextById.get(turnId);
    const text =
      (typeof authoritativeServerText === 'string' && authoritativeServerText) ||
      (typeof event.text === 'string' && event.text) ||
      '';
    const sentChars = agentTextSentCharsByTurn.get(turnId) ?? 0;
    const rawPlayedChars = resolvePlayedCharacterCount(text, event, sentChars);
    const playedChars = snapAgentTextOffsetGraphemeSafeFloor(
      text,
      rawPlayedChars
    );
    agentTextLastPlayedCharsByTurn.set(turnId, playedChars);
    if (text) {
      agentTextLastTextByTurn.set(turnId, text);
    }
    const targetChars = resolveAgentTextTargetChars({
      text,
      event,
      playedChars,
      lookaheadMs: devConfig.agentTextLookaheadMs,
      targetLang: turnTargetLangById.get(turnId),
      characterStartTimesMs: turnCharStartTimesMsByTurnId.get(turnId),
    });
    if (!event.audioEnded) {
      if (text && targetChars > sentChars) {
        const chunk = text.slice(sentChars, targetChars);
        if (chunk && sendAgentText(chunk, false)) {
          agentTextSentCharsByTurn.set(turnId, targetChars);
        }
      }
      return;
    }
    lastPlaybackEndAt = Date.now();
    // Truncated/barge-in audioEnded (playedMs + 100 < durationMs) MUST close the
    // agent_text segment immediately even during Simultaneous Speech so unplayed
    // future clauses are never fed into Soniox after interruption.
    if (isTruncatedAgentTextPlaybackEnd(event)) {
      closeAgentTextTurnWithFlush(turnId, targetChars, text);
      return;
    }
    if (!serverCompletedTurnIds.has(turnId) && isSimultaneousSpeechActive()) {
      // Simultaneous Speech: the client may drain a clause's TTS buffer before the
      // speaker has finished and the turn has completed. Keep the agent_text segment
      // open so subsequent clauses in the same ongoing turn keep streaming deltas,
      // but remember the client already finished audio so emitComplete closes it
      // immediately instead of waiting on the slow safety timer.
      if (text && targetChars > sentChars) {
        const chunk = text.slice(sentChars, targetChars);
        if (chunk && sendAgentText(chunk, false)) {
          agentTextSentCharsByTurn.set(turnId, targetChars);
        }
      }
      clientPlaybackEndedTurnIds.add(turnId);
      return;
    }
    closeAgentTextTurnWithFlush(turnId, targetChars, text);
  };

  const attachTurnTelemetry = (
    turnId: number,
    patch: Partial<LiveTurnTelemetry>
  ) => {
    const existing = turnTelemetryById.get(turnId);
    turnTelemetryById.set(turnId, {
      ...(existing ?? {}),
      ...patch,
    });
  };

  const noteTurnPolishOutcome = (
    turnId: number,
    outcome: PolishOutcome
  ): void => {
    polishOutcomeByTurn.set(turnId, outcome);
  };

  const noteTurnClauseSeal = (turnId: number): void => {
    clauseSealsByTurn.set(
      turnId,
      (clauseSealsByTurn.get(turnId) ?? 0) + 1
    );
    usageStats.clauseSeals += 1;
  };

  const hasOtherActiveNonLoopingTurn = (turnId: number): boolean => {
    for (const [otherTurnId, text] of committedInputTextByTurnId) {
      if (otherTurnId === turnId) continue;
      if (inputLoopTriggeredTurnIds.has(otherTurnId)) continue;
      if (text.trim().length > 0) return true;
    }
    return false;
  };

  const requestSttFinalizeForLoop = (
    _lane: SonioxLaneId,
    turnId: number
  ): void => {
    if (closed || isAborted() || awaitingFinalizeAck) return;
    // Never slice a healthy sibling lane mid-sentence just because another
    // lane's turn looped.
    if (hasOtherActiveNonLoopingTurn(turnId)) return;
    triggerFinalize(false);
  };

  const noteSttRepetitionLoop = (
    _lane: SonioxLaneId,
    turnId: number,
    loopOpts?: { inputLoop?: boolean }
  ): void => {
    const now = Date.now();
    while (
      recentRepetitionLoopTimestamps.length > 0 &&
      now - recentRepetitionLoopTimestamps[0]! > 60_000
    ) {
      recentRepetitionLoopTimestamps.shift();
    }
    if (!notedRepetitionLoopTurnIds.has(turnId)) {
      notedRepetitionLoopTurnIds.add(turnId);
      recentRepetitionLoopTimestamps.push(now);
    }
    if (
      loopOpts?.inputLoop === true ||
      recentRepetitionLoopTimestamps.length >= 2
    ) {
      sttSessionRef?.requestFreshRotation?.('loop_recovery');
    }
  };

  const emitTurnTelemetry = (telemetry: LiveTurnTelemetry) => {
    if (typeof telemetry.turnId === 'number') {
      attachTurnTelemetry(telemetry.turnId, telemetry);
    }
    if (!devConfig.emitTurnTelemetry || closed || isAborted()) return;
    const region = telemetry.sttRegion ?? getCurrentSttRegion();
    options.onTurnTelemetry?.({
      ...telemetry,
      sttBackend: telemetry.sttBackend ?? effectiveStt,
      ...(region ? { sttRegion: region } : {}),
      timestamp: telemetry.timestamp ?? Date.now(),
    });
  };

  // Only emit fatal auth/config/billing errors to onRuntimeError (never non-fatal
  // 429/529, which would trigger Auto Live's socket reconnect loop).
  const reportProviderAuthOrConfigError = (
    err: unknown,
    provider: 'gemini' | 'anthropic' | 'openrouter'
  ) => {
    if (closed || isAborted()) return;
    const message = resolveProviderAuthConfigErrorMessage(err, provider);
    if (message !== null) {
      options.onRuntimeError(message);
    }
  };

  const getOrCreateSonioxTtsClient = (): SonioxTtsWebSocketClient => {
    if (!sonioxTtsClient) {
      const pcmCoalesceMaxWaitMs =
        devOverrides.ttsPcmCoalesceMaxWaitMs !== undefined
          ? devConfig.ttsPcmCoalesceMaxWaitMs
          : options.ttsPcmCoalesceMaxWaitMs;
      sonioxTtsClient = new SonioxTtsWebSocketClient({
        apiKey,
        isClosed: () => closed || isAborted(),
        initialRegion: getCurrentSttRegion() ?? resolveDefaultSonioxRegion(),
        regionPreference: initialSessionDevConfig.sonioxRegion,
        candidateUrls: options.ttsCandidateUrls,
        connectTimeoutMs: options.ttsConnectTimeoutMs,
        hedgeDelayMs: options.ttsHedgeDelayMs,
        pingIntervalMs: options.ttsPingIntervalMs,
        streamIdleTimeoutMs: options.ttsStreamIdleTimeoutMs,
        pcmCoalesceMaxWaitMs,
        streamIdPrefix:
          modelSpec.pipeline === 'soniox-direct' ? 'direct' : 'live',
        logPrefix: '[UnifiedLiveBridge]',
        onReconnect: () => {
          usageStats.ttsReconnects = (usageStats.ttsReconnects ?? 0) + 1;
          emitActionableStdoutLog(
            'tts_reconnect:socket_reconnect',
            `[UnifiedLiveBridge] tts_reconnect sid=${telemetrySid ?? 'unknown'} cause=socket_reconnect`
          );
        },
      });
    }
    return sonioxTtsClient;
  };

  const clearFinalizeTimer = (): void => {
    if (finalizeTimer) {
      clearTimeout(finalizeTimer);
      finalizeTimer = null;
    }
  };

  const clearProvisionalStateForTurn = (turnId: number): void => {
    for (const [key, state] of provisionalStateByKey.entries()) {
      if (state.turnId === turnId) {
        if (state.timer) clearTimeout(state.timer);
        provisionalStateByKey.delete(key);
      }
    }
  };

  const clearAllProvisionalState = (): void => {
    for (const state of provisionalStateByKey.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    provisionalStateByKey.clear();
  };

  const resolveLangPairForLane = (
    lane?: SonioxLaneId
  ): LiveTurnLanguagePair | undefined => {
    if (lane === 'th') {
      return { sourceLang: 'th', targetLang: params.partnerLang };
    }
    if (lane === 'partner') {
      return { sourceLang: params.partnerLang, targetLang: 'th' };
    }
    if (params.direction === 'th-to-en') {
      return { sourceLang: 'th', targetLang: 'en' };
    }
    if (params.direction === 'en-to-th') {
      return { sourceLang: 'en', targetLang: 'th' };
    }
    if (params.direction === 'th-to-et') {
      return { sourceLang: 'th', targetLang: 'et' };
    }
    if (params.direction === 'et-to-th') {
      return { sourceLang: 'et', targetLang: 'th' };
    }
    return undefined;
  };

  const emitProvisionalCaption = (
    text: string,
    turnId: number,
    lane?: SonioxLaneId
  ) => {
    if (closed || isAborted()) return;
    if (inputLoopTriggeredTurnIds.has(turnId)) return;
    const key = `${lane ?? 'all'}:${turnId}`;
    const existing = provisionalStateByKey.get(key);
    const trimmed = text.trim();

    if (!trimmed) {
      if (!existing) return;
      if (existing.timer) {
        clearTimeout(existing.timer);
      }
      provisionalStateByKey.delete(key);
      if (existing.lastText) {
        const langs = resolveLangPairForLane(lane ?? existing.lane);
        options.onInputTranscript('', turnId, {
          ...(langs ?? {}),
          provisional: true,
        });
      }
      return;
    }

    const now = Date.now();
    if (existing) {
      existing.lastSeenFrameSeq = provisionalFrameSeq;
      if (existing.lastText === text && !existing.pendingText) {
        return;
      }
    }
    const langs = resolveLangPairForLane(lane);

    const flushNow = (emitText: string, emitLane?: SonioxLaneId) => {
      if (closed || isAborted() || !emitText.trim()) return;
      const emitLangs = resolveLangPairForLane(emitLane);
      options.onInputTranscript(emitText, turnId, {
        ...(emitLangs ?? {}),
        provisional: true,
      });
    };

    if (!existing || now - existing.lastEmitAt >= provisionalThrottleMs) {
      if (existing?.timer) {
        clearTimeout(existing.timer);
      }
      provisionalStateByKey.set(key, {
        turnId,
        lane,
        lastEmitAt: now,
        lastText: text,
        lastSeenFrameSeq: provisionalFrameSeq,
      });
      options.onInputTranscript(text, turnId, {
        ...(langs ?? {}),
        provisional: true,
      });
      return;
    }

    existing.pendingText = text;
    existing.pendingLane = lane;
    if (!existing.timer) {
      const waitMs = Math.max(
        1,
        provisionalThrottleMs - (now - existing.lastEmitAt)
      );
      existing.timer = setTimeout(() => {
        existing.timer = undefined;
        const pending = existing.pendingText;
        const pendingLane = existing.pendingLane;
        existing.pendingText = undefined;
        existing.pendingLane = undefined;
        if (!pending || pending === existing.lastText) return;
        existing.lastEmitAt = Date.now();
        existing.lastText = pending;
        flushNow(pending, pendingLane);
      }, waitMs);
    }
  };

  const recordSpokenOutputForOscillation = (
    turnId: number,
    text: string,
    now = Date.now(),
    lane?: SonioxLaneId
  ) => {
    const clean = text.trim();
    if (!clean) return;
    const existing = recentSpokenOutputs.find((entry) => entry.turnId === turnId);
    if (existing) {
      existing.text = clean;
      existing.at = now;
      if (lane) existing.lane = lane;
    } else {
      recentSpokenOutputs.push({ turnId, text: clean, at: now, ...(lane ? { lane } : {}) });
      while (recentSpokenOutputs.length > RECENT_SPOKEN_OUTPUT_LIMIT) {
        recentSpokenOutputs.shift();
      }
    }
  };

  const audioSequencer = new SpokenAudioTurnSequencer({
    emitAudio: (turnId, chunk) => {
      if (closed || isAborted() || cancelledAudioTurnIds.has(turnId)) return;
      markServerKnownTurn(turnId);
      const now = Date.now();
      const targetLang = turnTargetLangById.get(turnId);
      const chunkDurationMs = estimatePcm16ChunksDurationMs(
        [chunk],
        SONIOX_TTS_SAMPLE_RATE
      );
      // If the downstream client socket rejected the chunk (backpressure drop),
      // do not advance echo/playback timelines for audio the client never received.
      const accepted = options.onAudioChunk(chunk, turnId, targetLang);
      if (accepted === false) return;
      // New audio reached the client, so any earlier client-side audioEnded for
      // this turn no longer means playback is finished.
      clientPlaybackEndedTurnIds.delete(turnId);
      turnEmittedAudioMsByTurnId.set(
        turnId,
        (turnEmittedAudioMsByTurnId.get(turnId) ?? 0) + chunkDurationMs
      );
      if (targetLang) {
        echoTracker.noteAudioEmitted(
          turnId,
          resolveOutputLane(targetLang),
          chunkDurationMs
        );
      }
      clientPlaybackActiveUntilAt = Math.min(
        Math.max(clientPlaybackActiveUntilAt, now + 150) + chunkDurationMs,
        now + 30_000
      );
      const spokenText = turnOutputTextById.get(turnId);
      if (spokenText) {
        recordSpokenOutputForOscillation(
          turnId,
          spokenText,
          now,
          targetLang ? resolveOutputLane(targetLang) : undefined
        );
        // Opening agent_text pre-seed on first emitted audio chunk at playedMs=0
        // with the configured lookahead (700 ms default), so short/medium
        // utterances establish Soniox's lead time immediately on audio emission.
        if (
          !agentTextSentCharsByTurn.has(turnId) &&
          !agentTextEndedTurns.has(turnId)
        ) {
          const seedTargetChars = resolveAgentTextTargetChars({
            text: spokenText,
            event: { playedMs: 0, audioEnded: false },
            playedChars: 0,
            lookaheadMs: devConfig.agentTextLookaheadMs,
            targetLang,
            characterStartTimesMs: turnCharStartTimesMsByTurnId.get(turnId),
          });
          const seedText =
            seedTargetChars > 0 ? spokenText.slice(0, seedTargetChars) : '';
          if (seedText && sendAgentText(seedText, false)) {
            agentTextSentCharsByTurn.set(turnId, seedTargetChars);
          }
        }
      }
    },
    emitComplete: (turnId, empty) => {
      if (!empty) consecutiveStallRecycles = 0;
      markServerTurnInactive(turnId);
      const currentProcLagMs = noteSttProcLag();
      const sourceLang = turnSourceLangById.get(turnId);
      const targetLang = turnTargetLangById.get(turnId);
      const storedMeta = turnMetaById.get(turnId);
      const storedTelemetry = turnTelemetryById.get(turnId);
      const committedInputChars = (committedInputTextByTurnId.get(turnId) ?? '').length;
      const outputChars = (turnOutputTextById.get(turnId) ?? '').length;
      const turnPolishOutcome: PolishOutcome =
        polishOutcomeByTurn.get(turnId) ?? 'off';
      const turnGuardrailReason = guardrailReasonByTurn.get(turnId);
      const turnClauseSeals = clauseSealsByTurn.get(turnId) ?? 0;
      const echoDrop = echoDroppedTurnIds.has(turnId);
      const sanitizedGuardrailReason = turnGuardrailReason
        ? turnGuardrailReason
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, '_')
            .replace(/^_+|_+$/g, '')
        : '';
      const guardrailDropReason = turnGuardrailReason
        ? `guardrail_${sanitizedGuardrailReason || 'rejected'}`
        : null;
      const turnDropReason =
        storedTelemetry?.dropReason ??
        (empty
          ? echoDrop
            ? 'echo'
            : guardrailDropReason
          : null);
      const turnSubMode = resolveUsageSubMode(storedTelemetry);
      const turnSttLagMs =
        storedTelemetry?.sttLagMs ??
        Math.round(sttSessionRef?.getCurrentSttLagMs?.() ?? 0);
      const sttLangHist = (usageStats.sttLangHist ??= {});
      if (sourceLang) {
        sttLangHist[sourceLang] = (sttLangHist[sourceLang] ?? 0) + 1;
      }
      const dropBreakdownReason =
        turnDropReason ?? (empty && echoDrop ? 'echo' : null);
      const dropBreakdown = (usageStats.dropBreakdown ??= {});
      if (dropBreakdownReason) {
        dropBreakdown[dropBreakdownReason] =
          (dropBreakdown[dropBreakdownReason] ?? 0) + 1;
      }
      usageStats.sttProcLagMsMax = Math.max(
        usageStats.sttProcLagMsMax ?? 0,
        turnSttLagMs,
        currentProcLagMs
      );
      usageStats.turns += 1;
      if (empty) {
        usageStats.emptyTurns += 1;
        if (turnDropReason || echoDrop) usageStats.droppedTurns += 1;
      }
      recordUsageSessionCounters(telemetrySid, usageStats);
      if (turnPolishOutcome === 'polished') usageStats.polishedTurns += 1;
      if (turnPolishOutcome === 'skipped_trivial') usageStats.trivialSkips += 1;
      if (
        turnPolishOutcome === 'rescued_invalid' ||
        turnPolishOutcome === 'rescued_guardrail'
      ) {
        usageStats.rescuedTurns += 1;
      }
      polishOutcomeByTurn.delete(turnId);
      guardrailReasonByTurn.delete(turnId);
      clauseSealsByTurn.delete(turnId);
      emitUsageTelemetry('turn', {
        sid: telemetrySid,
        turnId,
        mode: params.turnMode,
        src: sourceLang ?? 'unknown',
        tgt: targetLang ?? 'unknown',
        inChars: committedInputChars,
        outChars: outputChars,
        subMode: turnSubMode,
        mtModel: storedTelemetry?.mtModel,
        mtTtftMs: storedTelemetry?.mtTtftMs,
        mtMs: storedTelemetry?.mtDurationMs,
        polish: turnPolishOutcome,
        ttsBackend: isTextOnly ? 'none' : params.liveTts,
        ttsFirstMs: storedTelemetry?.ttsFirstAudioMs,
        e2eMs: storedTelemetry?.e2eMs,
        sttLagMs: turnSttLagMs,
        empty: Boolean(empty),
        guardrail: turnGuardrailReason ?? null,
        dropReason: turnDropReason,
        echoDrop,
        aec: currentAecActive,
        clauseSeals: turnClauseSeals,
        ...(gatheringMode
          ? {
              gathering: true,
              hasSpeakerId: Boolean(storedMeta?.speakerId),
              voiceStatus: storedMeta?.speakerVoiceStatus ?? 'none',
            }
          : {}),
      });
      turnSourceLangById.delete(turnId);
      turnTargetLangById.delete(turnId);
      turnMetaById.delete(turnId);
      turnTelemetryById.delete(turnId);
      committedInputTextByTurnId.delete(turnId);
      if (inputLoopTriggeredTurnIds.has(turnId)) {
        // Keep inputLoopTriggeredTurnIds armed until the open router turn
        // dispatches or drops so subsequent looped tokens and late dispatch
        // never leak to iOS or emit a duplicate turnComplete.
        earlyCompletedInputLoopTurnIds.add(turnId);
      }
      notedRepetitionLoopTurnIds.delete(turnId);
      bargeInEmittedForTurnIds.delete(turnId);
      echoDroppedTurnIds.delete(turnId);
      clearProvisionalStateForTurn(turnId);
      cancelledAudioTurnIds.delete(turnId);
      clientProgressSeenTurns.delete(turnId);
      // Streaming TTS often finishes generating before the client finishes playing it.
      // Keep an open agent_text segment paced by playback_progress until audioEnded, then
      // clean up; a safety timer closes it if the client's audioEnded frame is lost.
      const agentTextStillPlaying =
        agentTextSentCharsByTurn.has(turnId) &&
        !agentTextEndedTurns.has(turnId);
      if (agentTextStillPlaying) {
        if (clientPlaybackEndedTurnIds.has(turnId)) {
          finishAgentTextTurn(turnId, true);
        } else {
          scheduleAgentTextSafetyEnd(turnId);
        }
      } else {
        finishAgentTextTurn(turnId, false);
      }
      echoTracker.forget(turnId);
      if (isAborted()) return;
      const region = getCurrentSttRegion();
      const fullDevTelemetry: Partial<LiveTurnTelemetry> =
        devConfig.emitTurnTelemetry && storedTelemetry ? storedTelemetry : {};
      const telemetry: CompactTurnTelemetry = {
        ...fullDevTelemetry,
        turnId,
        sttBackend: effectiveStt,
        ...(region ? { sttRegion: region } : {}),
        sttLagMs: turnSttLagMs,
        ...(typeof storedTelemetry?.mtTtftMs === 'number'
          ? { mtTtftMs: storedTelemetry.mtTtftMs }
          : {}),
        ...(typeof storedTelemetry?.mtDurationMs === 'number'
          ? { mtDurationMs: storedTelemetry.mtDurationMs }
          : {}),
        ...(typeof storedTelemetry?.turnDurationMs === 'number'
          ? { turnDurationMs: storedTelemetry.turnDurationMs }
          : {}),
        // Compact zero-PII status fields are ALWAYS attached (even empty/dropped turns
        // and even when Dev HUD telemetry is disabled) so iOS always sees dropReason
        // and scalar timings.
        ttsFirstAudioMs:
          typeof storedTelemetry?.ttsFirstAudioMs === 'number'
            ? storedTelemetry.ttsFirstAudioMs
            : null,
        e2eMs:
          typeof storedTelemetry?.e2eMs === 'number'
            ? storedTelemetry.e2eMs
            : null,
        dropReason: turnDropReason,
        echoDrop,
        guardrail: turnGuardrailReason ?? null,
        sttFinalLagMs: turnSttLagMs,
        sttProcLagMs: turnSttLagMs,
        guardrailRejectCount:
          storedTelemetry?.guardrailRejectCount ?? guardrailRejectCount,
        timestamp: storedTelemetry?.timestamp ?? Date.now(),
      };
      const meta: LiveTurnCompleteMeta = {
        ...(sourceLang && targetLang ? { sourceLang, targetLang } : {}),
        ...(storedMeta ?? {}),
        telemetry: telemetry as LiveTurnTelemetry,
      };
      options.onTurnComplete(empty, turnId, meta);
      notifySttTurnIdleIfIdle();
    },
  });

  const isPlaybackActiveNow = (now = Date.now()): boolean => {
    if (
      audioSequencer.speakingTurnId === null &&
      !audioSequencer.hasQueuedAudio() &&
      now >= clientPlaybackActiveUntilAt
    ) {
      clientPlaybackActiveUntilAt = 0;
    }
    return (
      !isTextOnly &&
      (audioSequencer.speakingTurnId !== null ||
        audioSequencer.hasQueuedAudio() ||
        now < clientPlaybackActiveUntilAt)
    );
  };

  const notifySttTurnIdleIfIdle = (): void => {
    if (closed || isAborted()) return;
    if (
      audioSequencer.speakingTurnId === null &&
      !audioSequencer.hasQueuedAudio() &&
      !isPlaybackActiveNow() &&
      agentTextSentCharsByTurn.size === 0
    ) {
      sttSessionRef?.notifyTurnIdle?.();
    }
  };

  const emitOutputTranscript = (text: string, turnId: number) => {
    if (!text || closed || isAborted()) return;
    markServerKnownTurn(turnId);
    const sourceLang = turnSourceLangById.get(turnId);
    const targetLang = turnTargetLangById.get(turnId);
    const nextAccumulated = (turnOutputTextById.get(turnId) ?? '') + text;
    turnOutputTextById.set(turnId, nextAccumulated);
    if (targetLang) {
      echoTracker.noteOutputText(turnId, resolveOutputLane(targetLang), text);
    }
    options.onOutputTranscript(
      text,
      turnId,
      sourceLang && targetLang ? { sourceLang, targetLang } : undefined
    );
  };

  const replaceOutputTranscript = (text: string, turnId: number): void => {
    if (!text || closed || isAborted()) return;
    markServerKnownTurn(turnId);
    const prevText = turnOutputTextById.get(turnId) ?? '';
    const prevSentChars = agentTextSentCharsByTurn.get(turnId) ?? 0;
    turnOutputTextById.set(turnId, text);
    const sourceLang = turnSourceLangById.get(turnId);
    const targetLang = turnTargetLangById.get(turnId);
    if (targetLang) {
      echoTracker.replaceOutputText(turnId, resolveOutputLane(targetLang), text);
    }
    // Realign agent_text state with corrected text. When the already-sent prefix
    // still matches (e.g. punctuation-only polish), keep the cursor intact so the
    // client never gets duplicate agent_text resends. Otherwise close any open
    // segment cleanly (even if another turn exists, so old + new text never
    // concatenate inside one unclosed segment) and reset per-turn state.
    const hadOpenAgentTextSegment =
      agentTextSentCharsByTurn.has(turnId) && !agentTextEndedTurns.has(turnId);
    const sentPrefixStillMatches =
      prevSentChars > 0 &&
      text.startsWith(prevText.slice(0, prevSentChars));
    if (!sentPrefixStillMatches) {
      if (hadOpenAgentTextSegment) {
        sendAgentText('', true);
      }
      agentTextSentCharsByTurn.delete(turnId);
      agentTextEndedTurns.delete(turnId);
      agentTextLastPlayedCharsByTurn.delete(turnId);
      agentTextLastTextByTurn.delete(turnId);
      turnCharStartTimesMsByTurnId.delete(turnId);
      turnCharTimestampStreamStateByTurnId.delete(turnId);
    }
    options.onOutputTranscript(
      '',
      turnId,
      sourceLang && targetLang ? { sourceLang, targetLang } : undefined,
      { replaceText: text }
    );
  };

  const emitTurnComplete = (empty: boolean | undefined, turnId: number): void => {
    markServerKnownTurn(turnId);
    markServerTurnInactive(turnId);
    serverCompletedTurnIds.delete(turnId);
    serverCompletedTurnIds.add(turnId);
    while (serverCompletedTurnIds.size > TURN_ID_RETENTION_LIMIT) {
      const oldest = serverCompletedTurnIds.values().next().value;
      if (oldest === undefined) break;
      serverCompletedTurnIds.delete(oldest);
    }
    audioSequencer.complete(turnId, empty);
  };

  const pruneCancelledTurnIds = (): void => {
    while (cancelledAudioTurnIds.size > CANCELLED_AUDIO_TURN_ID_LIMIT) {
      const oldest = cancelledAudioTurnIds.values().next().value;
      if (oldest === undefined) break;
      cancelledAudioTurnIds.delete(oldest);
    }
  };

  const getEffectiveSpeakerMemory = (): SpeakerMemory =>
    mergeGlossaryIntoSpeakerMemory(currentSpeakerMemory, currentSessionGlossary);

  const getKnownCopyThroughTerms = (): string[] => {
    const effectiveSpeakerMemory = getEffectiveSpeakerMemory();
    const gatheringCustomNames = speakerRegistry
      ? speakerRegistry
          .getAllProfiles()
          .map((profile) => profile.customName ?? '')
      : [];
    return [
      params.enSpeakerName,
      params.thSpeakerName,
      ...gatheringCustomNames,
      ...effectiveSpeakerMemory.vocabulary,
    ].filter((term) => typeof term === 'string' && term.trim().length >= 2);
  };

  const reserveLaneFirstAudioBarrier = (targetLang: LanguageCode) => {
    const prevBarrier =
      laneTtsFirstAudioBarrier.get(targetLang) ?? Promise.resolve();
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
    laneTtsFirstAudioBarrier.set(targetLang, nextBarrier);
    return { prevBarrier, markReady };
  };

  const host: LiveTranslatorHost = {
    params,
    gatheringMode,
    voiceAutoMatch,
    isClosedOrAborted: () => closed || isAborted(),
    getIsTextOnly: () => isTextOnly,
    getTone: () => currentTone,
    getEnSpeakerGender: () => currentEnGender,
    getThSpeakerGender: () => currentThGender,
    getSpeakerMemory: () => currentSpeakerMemory,
    getSessionGlossary: () => currentSessionGlossary,
    getScenePreset: () => currentScenePreset,
    getDevConfig: () => devConfig,
    getDevOverrides: () => devOverrides,
    getSttRegion: () => getCurrentSttRegion() ?? 'eu',
    getCurrentSttLagMs: () => sttSessionRef?.getCurrentSttLagMs?.() ?? 0,
    getCurrentProcessingLagMs: () =>
      sttSessionRef?.getCurrentProcessingLagMs?.() ??
      sttSessionRef?.getCurrentSttLagMs?.() ??
      0,
    resolveGeminiVoiceOverride,
    resolveSonioxVoiceOverride,
    getEffectiveSpeakerMemory,
    getKnownCopyThroughTerms,
    isSimultaneousSpeechActive: () => isSimultaneousSpeechActive(),
    getGatheringSpeakerProfile: (speakerId) =>
      speakerRegistry?.getProfile(speakerId),
    hasActiveOrPendingClonedVoices: () =>
      Object.keys(persistentFaceToFaceVoices).length > 0 ||
      Boolean(
        speakerRegistry
          ?.getAllProfiles()
          .some(
            (profile) =>
              profile.voiceStatus === 'cloning' ||
              profile.voiceStatus === 'cloned'
          ) || faceToFaceVoiceTracker?.hasActiveOrPendingClones()
      ),
    resolveFaceToFaceClonedVoice: (sourceLang) => {
      const slot = faceToFaceSlotForSourceLang(sourceLang);
      return (
        persistentFaceToFaceVoices[slot] ??
        faceToFaceVoiceTracker?.getClonedVoiceId(slot)
      );
    },
    resolveFaceToFaceMatchedVoice: (sourceLang) =>
      faceToFacePresetMatcher?.getMatchedVoice(
        faceToFaceSlotForSourceLang(sourceLang)
      ),
    contextTracker,
    audioSequencer,
    echoTracker,
    emitAudio: (turnId, chunk, timestamps) => {
      if (closed || isAborted() || cancelledAudioTurnIds.has(turnId)) return;
      accumulateTurnCharStartTimes(turnId, timestamps);
      audioSequencer.pushAudio(turnId, chunk);
    },
    getOrCreateSonioxTtsClient,
    getExistingSonioxTtsClient: () => sonioxTtsClient,
    setTurnLanguages: (turnId, langs) => {
      markServerKnownTurn(turnId);
      turnSourceLangById.set(turnId, langs.sourceLang);
      turnTargetLangById.set(turnId, langs.targetLang);
    },
    getTurnLanguages: (turnId) => {
      const sourceLang = turnSourceLangById.get(turnId);
      const targetLang = turnTargetLangById.get(turnId);
      return sourceLang && targetLang ? { sourceLang, targetLang } : undefined;
    },
    mergeTurnMeta: (turnId, patch) => {
      markServerKnownTurn(turnId);
      const existing = turnMetaById.get(turnId);
      turnMetaById.set(turnId, {
        ...(existing ?? {}),
        ...patch,
      });
    },
    emitOutputTranscript,
    replaceOutputTranscript,
    setFinalOutputText: (turnId, text, hadAudibleAudio) => {
      markServerKnownTurn(turnId);
      turnOutputTextById.set(turnId, text);
      if (hadAudibleAudio) {
        const targetLang = turnTargetLangById.get(turnId);
        recordSpokenOutputForOscillation(
          turnId,
          text,
          Date.now(),
          targetLang ? resolveOutputLane(targetLang) : undefined
        );
      }
    },
    emitTurnComplete,
    emitTurnProgress: (turnId) => {
      if (!closed && !isAborted()) {
        options.onTurnProgress?.(turnId);
      }
    },
    emitHealthEvent,
    emitGuardrailEvent,
    getPartnerProfile: () => currentPartnerProfile,
    sendAgentText,
    attachTurnTelemetry,
    emitTurnTelemetry,
    noteTurnPolishOutcome,
    noteTurnClauseSeal,
    noteSttRepetitionLoop,
    requestSttFinalizeForLoop,
    emitRuntimeError: (message) => {
      if (!closed && !isAborted()) {
        options.onRuntimeError(message);
      }
    },
    reportProviderAuthOrConfigError,
    isTurnAudioCancelled: (turnId) => cancelledAudioTurnIds.has(turnId),
    markTurnAudioCancelled: (turnId) => {
      cancelledAudioTurnIds.add(turnId);
    },
    unmarkTurnAudioCancelled: (turnId) => {
      cancelledAudioTurnIds.delete(turnId);
    },
    pruneCancelledTurnIds,
    clearClientPlaybackDeadline: () => {
      clientPlaybackActiveUntilAt = 0;
    },
    resolveLangPairForLane,
    reserveLaneFirstAudioBarrier,
  };

  const translator: LiveTurnTranslator = isSonioxDirectOrPolish
    ? createSonioxDirectTurnTranslator(host, options)
    : modelSpec.pipeline === 'gemini-live-native'
      ? createGeminiLiveSlotTranslator(host, options)
      : createLlmTurnTranslator(host, options);

  const clearSimultaneousEchoHold = () => {
    if (simultaneousEchoResumeTimer) {
      clearTimeout(simultaneousEchoResumeTimer);
      simultaneousEchoResumeTimer = null;
    }
    simultaneousEchoHoldUntilAt = 0;
  };

  const armSimultaneousEchoResumeTimer = (delayMs: number) => {
    simultaneousEchoResumeTimer = setTimeout(() => {
      simultaneousEchoResumeTimer = null;
      if (closed || isAborted()) return;
      const remainingMs = simultaneousEchoHoldUntilAt - Date.now();
      if (remainingMs > 0) {
        armSimultaneousEchoResumeTimer(remainingMs);
        return;
      }
      if (simultaneousEchoHoldUntilAt > 0) {
        simultaneousEchoHoldUntilAt = 0;
        translator.onDevConfigUpdate?.(devConfig, devConfig);
      }
    }, delayMs);
    simultaneousEchoResumeTimer.unref?.();
  };

  const engageSimultaneousEchoHold = (now: number) => {
    if (simultaneousEchoHoldUntilAt > now) {
      // The active cooldown window already covers this trip; never slide it forward.
      return;
    }
    simultaneousEchoHoldUntilAt = now + simultaneousEchoCooldownMs;
    if (simultaneousEchoResumeTimer) {
      clearTimeout(simultaneousEchoResumeTimer);
    }
    armSimultaneousEchoResumeTimer(simultaneousEchoCooldownMs);
    translator.onDevConfigUpdate?.(devConfig, devConfig);
  };

  const buildCurrentStartConfig = () => {
    const cfgParams: SonioxLiveConfigParams = {
      direction: params.direction,
      partnerLang: params.partnerLang,
      turnMode: params.turnMode,
      tone: currentTone,
      enSpeakerName: params.enSpeakerName,
      thSpeakerName: params.thSpeakerName,
      speakerGender: currentEnGender,
      relationshipPreset: currentPartnerProfile?.relationshipPreset,
      recentContext: params.recentContext,
      speakerMemory: currentSpeakerMemory,
      sampleRate: inputSampleRate,
      scenePreset: currentScenePreset,
      sessionGlossary: currentSessionGlossary || undefined,
      pausePacing: currentPausePacing,
      enableSpeakerDiarization,
      gatheringMode,
      partnerProfile: currentPartnerProfile,
      enableAgentTextInput: true,
      enableReconnect: true,
      idleTimeoutMs: 20000,
      endpointLatencyAdjustmentLevel: 1,
      endpointSensitivity: 0.0,
      ...(devOverrides.maxEndpointDelayMs !== undefined
        ? { maxEndpointDelayMs: devConfig.maxEndpointDelayMs }
        : {}),
      ...(devConfig.languageHintsStrict !== 'auto'
        ? { languageHintsStrict: devConfig.languageHintsStrict }
        : {}),
    };
    return isSonioxDirectOrPolish
      ? buildSonioxFastStartConfig(cfgParams)
      : buildSonioxLiveStartConfig(cfgParams);
  };

  // Start optional parallel translator pre-warm (e.g. `gemini-live-1` slots) before STT handshake
  translator.startPrewarm?.();
  // Prewarm the Soniox TTS WebSocket in parallel with the STT handshake (not waiting
  // for onSttConnected) whenever this session will actually speak through Soniox TTS.
  if (
    !isTextOnly &&
    (params.liveTts === 'soniox-tts-rt-v2' || isSimultaneousSpeechActive())
  ) {
    getOrCreateSonioxTtsClient().prewarm();
  }

  let sttSession: LiveSttSession;
  try {
    const geminiLanguageCodes = resolveGeminiTranscribeLanguageCodes(
      params.direction,
      params.partnerLang
    );
    const getAsrStallTimeoutMs = () =>
      devOverrides.asrStallTimeoutMs !== undefined
        ? devConfig.asrStallTimeoutMs
        : options.sttAsrStallTimeoutMs ?? SONIOX_STT_ASR_STALL_TIMEOUT_MS;
    sttSession =
      effectiveStt === 'gemini-transcribe-live-1'
        ? await connectLiveSttSession({
            backend: effectiveStt,
            options,
            isAborted,
            buildSonioxStartConfig: buildCurrentStartConfig,
            getAsrStallTimeoutMs,
            buildGeminiSessionHints: () => {
              const glossary = parseGlossaryTerms(currentSessionGlossary || '');
              const vocab = currentSpeakerMemory.vocabulary ?? [];
              return {
                languageCodes: geminiLanguageCodes,
                customVocabulary: buildGeminiCustomVocabulary([
                  ...glossary,
                  ...vocab,
                ]),
              };
            },
          })
        : await SonioxSttSession.connect({
            apiKey: options.apiKey,
            inputSampleRate:
              options.params.inputSampleRate === 8000 ? 8000 : 16000,
            ambientNoisy: Boolean(options.params.ambientNoisy),
            isAborted,
            buildStartConfig: buildCurrentStartConfig,
            candidateUrls: options.sttCandidateUrls,
            regionPreference: options.params.devConfig?.sonioxRegion,
            webSocketFactory: options.webSocketFactory,
            connectTimeoutMs: options.sttConnectTimeoutMs,
            verifyTimeoutMs: options.sttVerifyTimeoutMs,
            hedgeDelayMs: options.sttHedgeDelayMs,
            pingIntervalMs: options.sttPingIntervalMs,
            staleTimeoutMs: options.sttStaleTimeoutMs,
            asrStallTimeoutMs: options.sttAsrStallTimeoutMs,
            getAsrStallTimeoutMs,
            refreshIdleDelayMs: options.sttRefreshIdleDelayMs,
            ...(options.sttMaxSessionMs !== undefined
              ? { maxSessionMs: options.sttMaxSessionMs }
              : {}),
            maxBufferedBytes: options.maxSonioxWsBufferedBytes,
            logPrefix: '[UnifiedLiveBridge]',
            isAcceptedSpeechToken: (token) =>
              typeof token.text === 'string' &&
              /[\p{L}\p{N}]/u.test(token.text) &&
              token.text !== '<end>' &&
              token.text !== '<fin>' &&
              token.translation_status !== 'translation' &&
              !isStrayThirdLanguageNoiseToken(token, params.partnerLang),
          });
    sttSessionRef = sttSession;
    activeSttRegion = sttSession.region;

    await translator.awaitInitialPrewarmIfNeeded?.();
    sttSession.assertPostHandshakeHealthy();
  } catch (setupErr) {
    closed = true;
    translator.dispose();
    throw setupErr;
  }

  const markEchoDrop = (turnId: number): void => {
    if (!echoDroppedTurnIds.has(turnId)) {
      echoDroppedTurnIds.add(turnId);
      usageStats.echoDrops += 1;
    }
  };

  const emitDroppedTurnTelemetry = (
    turn: CompletedSonioxTurn,
    turnId: number,
    dropReason: string,
    timestamp?: number
  ): void => {
    const sttRegion = getCurrentSttRegion();
    emitTurnTelemetry({
      turnId,
      sttBackend: effectiveStt,
      ...(sttRegion ? { sttRegion } : {}),
      dropReason,
      ...(typeof turn.rawAvgConfidence === 'number'
        ? { rawAvgConfidence: turn.rawAvgConfidence }
        : {}),
      ...(typeof turn.avgConfidence === 'number'
        ? { calibratedConfidence: turn.avgConfidence }
        : {}),
      ...(typeof turn.durationMs === 'number'
        ? { turnDurationMs: turn.durationMs }
        : {}),
      sttLagMs: Math.round(sttSession.getCurrentSttLagMs()),
      timestamp: timestamp ?? Date.now(),
    });
  };

  const faceToFaceMaxClones =
    devOverrides.maxClonedSpeakers !== undefined
      ? devConfig.maxClonedSpeakers
      : options.voiceCloneClientOptions?.maxClones ?? 2;
  const voiceManagerMaxClones = gatheringMode
    ? effectiveMaxClonedSpeakers
    : faceToFaceMaxClones;
  voiceManager =
    (gatheringMode || faceToFaceAutoClone) && gatheringAutoClone
      ? options.voiceManager ??
        new SonioxEphemeralVoiceManager({
          apiKey,
          sessionTag: gatheringSessionTag,
          ...(options.voiceCloneClientOptions ?? {}),
          ...(voiceManagerMaxClones !== undefined
            ? { maxClones: voiceManagerMaxClones }
            : {}),
          baseUrl:
            options.voiceCloneClientOptions?.baseUrl ??
            resolveSonioxVoiceApiBaseUrl(
              getCurrentSttRegion() ?? resolveDefaultSonioxRegion()
            ),
          logPrefix: '[UnifiedLiveBridge][VoiceClone]',
        })
      : null;

  const maybeStartSpeakerVoiceClone = (
    speakerId: string,
    enrollmentPcm: Buffer,
    sampleRate: number
  ): GatheringSpeakerProfile | undefined => {
    if (
      isTextOnly ||
      !voiceManager ||
      !gatheringAutoClone ||
      !speakerRegistry ||
      closed ||
      isAborted()
    ) {
      return undefined;
    }
    if (!speakerRegistry.markCloning(speakerId)) {
      return undefined;
    }
    let profile = speakerRegistry.getProfile(speakerId);
    if (profile) {
      options.onGatheringSpeaker?.(profile);
    }
    getOrCreateSonioxTtsClient().prewarm();
    const started = voiceManager.enrollSpeakerVoice(
      speakerId,
      enrollmentPcm,
      sampleRate,
      {
        onReady: (voiceId) => {
          if (closed || isAborted()) return;
          if (speakerRegistry.markCloned(speakerId, voiceId)) {
            usageStats.gatheringClones += 1;
            const updated = speakerRegistry.getProfile(speakerId);
            if (updated) {
              profile = updated;
              options.onGatheringSpeaker?.(updated);
            }
          }
        },
        onFailed: () => {
          if (closed || isAborted()) return;
          if (speakerRegistry.markCloneFailed(speakerId)) {
            usageStats.gatheringCloneFails += 1;
            const updated = speakerRegistry.getProfile(speakerId);
            if (updated) {
              profile = updated;
              options.onGatheringSpeaker?.(updated);
            }
          }
        },
      }
    );
    if (!started) {
      if (speakerRegistry.markCloneFailed(speakerId)) {
        usageStats.gatheringCloneFails += 1;
        const failedProfile = speakerRegistry.getProfile(speakerId);
        if (failedProfile) {
          profile = failedProfile;
          options.onGatheringSpeaker?.(failedProfile);
        }
      }
    }
    return profile;
  };

  const maybeStartFaceToFaceVoiceClone = (
    slot: FaceToFaceVoiceSlot,
    enrollmentPcm: Buffer,
    sampleRate: number
  ): void => {
    if (
      isTextOnly ||
      !voiceManager ||
      !faceToFaceAutoClone ||
      !faceToFaceVoiceTracker ||
      persistentFaceToFaceVoices[slot] ||
      closed ||
      isAborted()
    ) {
      return;
    }
    if (!faceToFaceVoiceTracker.markCloning(slot)) return;
    getOrCreateSonioxTtsClient().prewarm();
    const started = voiceManager.enrollSpeakerVoice(
      slot,
      enrollmentPcm,
      sampleRate,
      {
        onReady: (voiceId) => {
          if (
            !closed &&
            !isAborted() &&
            faceToFaceVoiceTracker.markCloned(slot, voiceId)
          ) {
            usageStats.gatheringClones += 1;
            console.info(
              `[UnifiedLiveBridge][VoiceClone] Face-to-Face cloned voice ready (slot=${slot}).`
            );
          }
        },
        onFailed: () => {
          if (
            !closed &&
            !isAborted() &&
            faceToFaceVoiceTracker.markCloneFailed(slot)
          ) {
            usageStats.gatheringCloneFails += 1;
          }
        },
      }
    );
    if (!started) {
      if (faceToFaceVoiceTracker.markCloneFailed(slot)) {
        usageStats.gatheringCloneFails += 1;
      }
    }
  };

  translator.onSttConnected?.();

  const dispatchValidatedTurn = (
    turn: CompletedSonioxTurn,
    turnId: number,
    lane?: SonioxLaneId
  ) => {
    clearProvisionalStateForTurn(turnId);
    const hadEarlyInputLoopCompletion =
      earlyCompletedInputLoopTurnIds.delete(turnId);
    inputLoopTriggeredTurnIds.delete(turnId);
    notedRepetitionLoopTurnIds.delete(turnId);
    if (hadEarlyInputLoopCompletion) {
      turnSourceLangById.delete(turnId);
      turnTargetLangById.delete(turnId);
      turnMetaById.delete(turnId);
      turnTelemetryById.delete(turnId);
      committedInputTextByTurnId.delete(turnId);
      bargeInEmittedForTurnIds.delete(turnId);
      echoDroppedTurnIds.delete(turnId);
      return;
    }
    markServerActiveTurn(turnId);
    const now = Date.now();
    const rawCleaned = cleanLiveTranscript(turn.text);
    const deloopedInput = deloopTranscript(rawCleaned);
    const cleanedOriginalRaw = deloopedInput.droppedEntirely
      ? ''
      : deloopedInput.text;
    const cleanedForLang = cleanedOriginalRaw || rawCleaned || turn.text;
    const langs = resolveLaneAwareTurnLanguages({
      text: cleanedForLang,
      lane,
      direction: params.direction,
      partnerLang: params.partnerLang,
      detectedLangHint: turn.detectedLangHint,
    });
    const cleanedOriginal = applySpeakerMemoryCorrectionsToTranscript(
      cleanedOriginalRaw,
      getEffectiveSpeakerMemory(),
      langs.sourceLang
    );
    // Record languages before hygiene drops so dropped-turn telemetry/stats always
    // know source/target language even when no translator dispatch occurs.
    turnSourceLangById.set(turnId, langs.sourceLang);
    turnTargetLangById.set(turnId, langs.targetLang);
    const confLabel =
      typeof turn.avgConfidence === 'number'
        ? turn.avgConfidence.toFixed(2)
        : 'n/a';

    // 1. Confidence-gated phantom, short-turn rate burst, loop, and calibrated noise checks
    const phantomOptions = {
      calibratedConfidence: turn.avgConfidence,
      durationMs: turn.durationMs,
      isAuto: params.turnMode === 'auto',
      phantomFilterConfidence: devConfig.phantomFilterConfidence,
    };
    const isPhantom =
      Boolean(cleanedOriginal) &&
      isConfidenceGatedPhantom(cleanedOriginal, phantomOptions);
    const isForeignOrNoise =
      !cleanedOriginal ||
      isPhantom ||
      isForeignOrNoiseHallucination(
        cleanedOriginal,
        params.partnerLang,
        phantomOptions
      );
    const isRatePhantom =
      !isForeignOrNoise &&
      devConfig.enableRatePhantomGate &&
      isShortTurnRatePhantom(
        cleanedOriginal,
        turn.durationMs,
        turn.avgConfidence,
        langs.sourceLang,
        { confidenceThreshold: devConfig.phantomFilterConfidence }
      );
    const noiseGateTurn = Array.isArray(turn.tokens)
      ? {
          ...turn,
          thirdLangRatio: computeThirdLangRatio(
            turn.tokens,
            params.partnerLang
          ),
        }
      : turn;
    const isLowConfNoise =
      !isForeignOrNoise &&
      !isRatePhantom &&
      isLowConfidenceAutoNoiseFragment(
        noiseGateTurn,
        params.turnMode,
        cleanedOriginal,
        {
          ...(devOverrides.asrMinConfidenceFloor !== undefined
            ? { minConfidenceFloor: devConfig.asrMinConfidenceFloor }
            : {}),
          enableRatePhantomGate: devConfig.enableRatePhantomGate,
          phantomFilterConfidence: devConfig.phantomFilterConfidence,
          partnerLang: params.partnerLang,
        }
      );
    const isHesitationFiller =
      !isForeignOrNoise &&
      !isRatePhantom &&
      params.turnMode === 'auto' &&
      isStandaloneHesitationFiller(cleanedOriginal);

    if (
      isForeignOrNoise ||
      isRatePhantom ||
      isLowConfNoise ||
      isHesitationFiller
    ) {
      const dropReason = !rawCleaned
        ? 'empty'
        : deloopedInput.droppedEntirely
        ? 'loop'
        : isPhantom
        ? 'phantom'
        : isForeignOrNoise
        ? 'foreign-noise'
        : isRatePhantom
        ? 'rate-phantom'
        : isHesitationFiller
        ? 'hesitation-filler'
        : 'low-conf';
      console.info(
        `[UnifiedLiveBridge] Dropped turn ${turnId} (${lane ?? 'all'}, ${cleanedOriginal.length} chars, conf=${confLabel}, reason=${dropReason}).`
      );
      emitDroppedTurnTelemetry(turn, turnId, dropReason, now);
      inputLoopTriggeredTurnIds.delete(turnId);
      translator.onTurnDropped?.(lane, turnId);
      if (!closed && !isAborted()) {
        emitTurnComplete(true, turnId);
      }
      return;
    }

    // 2. Consecutive-turn echo-oscillation circuit breaker: break Turn N output -> Turn N+1 input loops
    while (
      recentSpokenOutputs.length > 0 &&
      now - recentSpokenOutputs[0]!.at > ECHO_OSCILLATION_RETENTION_MS
    ) {
      recentSpokenOutputs.shift();
    }
    if (devConfig.echoOscillationEnabled && !currentOutputIsolated) {
      const incomingLane: SonioxLaneId =
        lane && lane !== 'all'
          ? lane
          : resolveOutputLane(langs.sourceLang);
      const highConfidenceIncoming =
        typeof turn.avgConfidence === 'number' &&
        Number.isFinite(turn.avgConfidence) &&
        turn.avgConfidence >= 0.65;
      for (let i = recentSpokenOutputs.length - 1; i >= 0; i--) {
        const prevSpoken = recentSpokenOutputs[i]!;
        const elapsedMs = now - prevSpoken.at;
        if (prevSpoken.turnId === turnId) continue;
        if (elapsedMs > ECHO_OSCILLATION_RETENTION_MS) continue;
        const withinAcousticEchoWindow =
          isPlaybackActiveNow(now) ||
          echoTracker.isEchoRisk('all', now) ||
          (lastPlaybackEndAt > 0 &&
            now - lastPlaybackEndAt <= POST_PLAYBACK_ECHO_WINDOW_MS);
        if (!withinAcousticEchoWindow) {
          continue;
        }
        // Never drop a high-confidence human reply speaking the opposite lane.
        if (
          highConfidenceIncoming &&
          prevSpoken.lane !== undefined &&
          prevSpoken.lane !== incomingLane
        ) {
          continue;
        }
        if (detectEchoOscillation(prevSpoken.text, cleanedOriginal, elapsedMs)) {
          console.warn(
            `[UnifiedLiveBridge] Echo oscillation circuit breaker tripped on turn ${turnId} (matched spoken turn ${prevSpoken.turnId}, elapsed=${now - prevSpoken.at}ms).`
          );
          turnMetaById.set(turnId, {
            sourceLang: langs.sourceLang,
            targetLang: langs.targetLang,
            echoFiltered: true,
          });
          markEchoDrop(turnId);
          engageSimultaneousEchoHold(now);
          emitHealthEvent({
            code: 'echo_leak',
            severity: 'warn',
            message:
              'Speaker echo detected — switching to safer echo protection.',
            detail: `turn=${turnId} matchedTurn=${prevSpoken.turnId} elapsedMs=${Math.max(0, now - prevSpoken.at)}`,
          });
          emitDroppedTurnTelemetry(turn, turnId, 'echo-oscillation', now);
          inputLoopTriggeredTurnIds.delete(turnId);
          translator.onTurnDropped?.(lane, turnId);
          if (!closed && !isAborted()) {
            emitTurnComplete(true, turnId);
          }
          return;
        }
      }
    }

    // 3. Zero-word-mutation question restoration & span alignment
    const mtInputText = restoreMissingQuestionMark(
      cleanedOriginal,
      langs.sourceLang
    );
    const alignedUncertainSpans = alignUncertainSpans(
      mtInputText,
      turn.uncertainSpans
    );

    // 3b. Gathering Mode room-speaker registration, clean PCM extraction, and async voice cloning
    let gatheringSpeakerId: string | undefined;
    let gatheringSpeakerProfile: GatheringSpeakerProfile | undefined;
    if (gatheringMode && speakerRegistry && langs.targetLang === 'th') {
      const resolvedSpeakerId = speakerRegistry.resolveEffectiveSpeakerId(
        turn.speaker,
        now
      );
      gatheringSpeakerId = resolvedSpeakerId;
      const wasNewSpeaker = !speakerRegistry.getProfile(resolvedSpeakerId);
      let profile = speakerRegistry.ensureSpeaker(resolvedSpeakerId);
      let shouldEmitPresetProfile = wasNewSpeaker;
      let readyClonePcm: Buffer | undefined;

      if (
        pcmRingBuffer &&
        hasCleanVoiceWindow(turn)
      ) {
        const cleanSlice = pcmRingBuffer.extractCleanRange(
          turn.turnStartMs,
          turn.turnEndMs
        );
        if (cleanSlice.pcm.byteLength > 0) {
          const speechResult = speakerRegistry.recordSpeakerSpeech(
            resolvedSpeakerId,
            cleanSlice.pcm,
            inputSampleRate,
            now,
            Boolean(turn.speaker?.trim())
          );
          profile = speechResult.profile;
          if (speechResult.changed) {
            shouldEmitPresetProfile = true;
          }
          if (
            speechResult.readyForClone &&
            speechResult.enrollmentPcm &&
            voiceManager &&
            gatheringAutoClone
          ) {
            readyClonePcm = speechResult.enrollmentPcm;
          }
        }
      }

      if (shouldEmitPresetProfile && !closed && !isAborted()) {
        options.onGatheringSpeaker?.(profile);
      }

      if (!isTextOnly && readyClonePcm) {
        const startedProfile = maybeStartSpeakerVoiceClone(
          resolvedSpeakerId,
          readyClonePcm,
          inputSampleRate
        );
        if (startedProfile) {
          profile = startedProfile;
        }
      }

      gatheringSpeakerProfile = profile;
    }

    // 3c. Face-to-Face Auto Live per-speaker clean PCM extraction & ephemeral voice auto-cloning
    if (
      faceToFaceAutoClone &&
      faceToFaceVoiceTracker &&
      pcmRingBuffer &&
      hasCleanVoiceWindow(turn)
    ) {
      const slot = faceToFaceSlotForSourceLang(langs.sourceLang);
      if (!persistentFaceToFaceVoices[slot]) {
        const cleanSlice = pcmRingBuffer.extractCleanRange(
          turn.turnStartMs,
          turn.turnEndMs
        );
        if (cleanSlice.pcm.byteLength > 0) {
          const speechResult = faceToFaceVoiceTracker.recordSpeech(
            slot,
            cleanSlice.pcm,
            inputSampleRate
          );
          if (
            !isTextOnly &&
            speechResult.readyForClone &&
            speechResult.enrollmentPcm
          ) {
            maybeStartFaceToFaceVoiceClone(
              slot,
              speechResult.enrollmentPcm,
              speechResult.sampleRate
            );
          }
        }
      }
    }

    // 3d. Face-to-Face acoustic preset voice auto-matching (opt-in voiceMatch=1)
    if (
      faceToFaceVoiceAutoMatch &&
      faceToFacePresetMatcher &&
      pcmRingBuffer &&
      hasCleanVoiceWindow(turn)
    ) {
      const slot = faceToFaceSlotForSourceLang(langs.sourceLang);
      const hasCloneForSlot =
        Boolean(persistentFaceToFaceVoices[slot]) ||
        Boolean(faceToFaceVoiceTracker?.getClonedVoiceId(slot));
      if (!hasCloneForSlot) {
        const cleanSlice = pcmRingBuffer.extractCleanRange(
          turn.turnStartMs,
          turn.turnEndMs
        );
        if (cleanSlice.pcm.byteLength > 0) {
          const speakerGender = resolveSonioxFastSpeakerGender({
            sourceLang: langs.sourceLang,
            enSpeakerGender: currentEnGender,
            thSpeakerGender: currentThGender,
          });
          const matchResult = faceToFacePresetMatcher.recordSpeech(
            slot,
            cleanSlice.pcm,
            inputSampleRate,
            { gender: speakerGender, sourceLang: langs.sourceLang }
          );
          if (matchResult.newlyMatched) {
            emitUsageTelemetry('voice_preset_matched', {
              sid: telemetrySid,
              slot,
              voice: matchResult.voiceId,
              src: langs.sourceLang,
              pitchHz: matchResult.profile?.medianPitchHz,
            });
          }
        }
      }
    }

    const turnCompleteMeta: LiveTurnCompleteMeta = {
      sourceLang: langs.sourceLang,
      targetLang: langs.targetLang,
      ...(typeof turn.avgConfidence === 'number'
        ? { avgConfidence: turn.avgConfidence }
        : {}),
      ...(alignedUncertainSpans && alignedUncertainSpans.length > 0
        ? { uncertainSpans: alignedUncertainSpans }
        : {}),
      ...(typeof turn.speakingRateWpm === 'number'
        ? { speakingRateWpm: turn.speakingRateWpm }
        : {}),
      ...(gatheringSpeakerProfile
        ? {
            speakerId: gatheringSpeakerProfile.speakerId,
            speakerLabel:
              gatheringSpeakerProfile.customName ||
              gatheringSpeakerProfile.label,
            speakerColorIndex: gatheringSpeakerProfile.colorIndex,
            speakerVoiceStatus: gatheringSpeakerProfile.voiceStatus,
          }
        : {}),
    };
    turnMetaById.set(turnId, turnCompleteMeta);
    turnSourceLangById.set(turnId, langs.sourceLang);
    turnTargetLangById.set(turnId, langs.targetLang);

    const hasInputMetadata =
      typeof turn.avgConfidence === 'number' ||
      Boolean(alignedUncertainSpans && alignedUncertainSpans.length > 0) ||
      typeof turn.speakingRateWpm === 'number' ||
      Boolean(gatheringSpeakerProfile);
    if (turn.unemittedInputDelta || hasInputMetadata) {
      options.onInputTranscript(turn.unemittedInputDelta ?? '', turnId, {
        ...turnCompleteMeta,
        echoFiltered: true,
      });
    }

    const currentSttLagMs = sttSession.getCurrentSttLagMs();
    attachTurnTelemetry(turnId, {
      turnId,
      sttLagMs: Math.round(currentSttLagMs),
      ...(typeof turn.durationMs === 'number'
        ? { turnDurationMs: turn.durationMs }
        : {}),
      ...(typeof turn.rawAvgConfidence === 'number'
        ? { rawAvgConfidence: turn.rawAvgConfidence }
        : {}),
      ...(typeof turn.avgConfidence === 'number'
        ? { calibratedConfidence: turn.avgConfidence }
        : {}),
    });

    const task: DispatchedLiveTurnTask = {
      turn,
      turnId,
      langs,
      lane,
      cleanedOriginal,
      mtInputText,
      alignedUncertainSpans,
      ...(gatheringSpeakerId ? { gatheringSpeakerId } : {}),
      ...(gatheringSpeakerProfile ? { gatheringSpeakerProfile } : {}),
      enqueuedAt: now,
      sttLagMs: currentSttLagMs,
    };
    translator.onTurnDispatched(task);

    const stickyNormText = cleanedOriginal
      .normalize('NFC')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
    const previousStickyTurn = lastStickyFinalizedTurn;
    const isRepeatedShortTurn =
      stickyNormText.length >= 2 &&
      stickyNormText.length <= 48 &&
      previousStickyTurn !== null &&
      previousStickyTurn.normText === stickyNormText &&
      now - previousStickyTurn.atMs >= 0 &&
      now - previousStickyTurn.atMs <= 12_000;
    const isLowConfidenceTurn =
      typeof turn.avgConfidence === 'number' &&
      Number.isFinite(turn.avgConfidence) &&
      turn.avgConfidence < 0.62;
    lastStickyFinalizedTurn = {
      normText: stickyNormText,
      atMs: now,
      avgConfidence: turn.avgConfidence,
    };
    if (isRepeatedShortTurn || isLowConfidenceTurn) {
      sttSessionRef?.requestFreshRotation?.('loop_recovery');
    }
  };

  const initialSplitConfig = resolveSplitOnSpeakerChange(devConfig);
  const laneRouter = new SonioxLanguageLaneRouter({
    direction: params.direction,
    partnerLang: params.partnerLang,
    turnMode: params.turnMode,
    pausePacing: currentPausePacing,
    splitOnSpeakerChange: initialSplitConfig.enabled,
    splitOnSpeakerChangeAllLanes: initialSplitConfig.allLanes,
    gatheringMode,
    coalesceTuning: buildCoalesceTuning(devOverrides, devConfig),
    ...(devOverrides.laneIdleFlushMs !== undefined
      ? { laneIdleFlushMs: devConfig.laneIdleFlushMs }
      : {}),
    // Enable SpokenOutputEchoTracker during active playback drain in both auto and manual modes
    echoGuard: echoTracker,
    echoGuardEnabled: devConfig.echoGuardEnabled,
    callbacks: {
      onStrayNoiseTokens: (count) => {
        usageStats.strayNoiseTokens =
          (usageStats.strayNoiseTokens ?? 0) + Math.max(0, count);
      },
      onInputTranscript: (text, turnId, lane, liveSpeakerId) => {
        if (closed || isAborted()) return;
        clearProvisionalStateForTurn(turnId);
        const committed = (committedInputTextByTurnId.get(turnId) ?? '') + text;
        committedInputTextByTurnId.set(turnId, committed);
        if (inputLoopTriggeredTurnIds.has(turnId)) {
          return;
        }
        const cleanCommitted = cleanLiveTranscript(committed);
        const deloopedCommitted = deloopTranscript(cleanCommitted);
        const isRunawayInputLoop =
          deloopedCommitted.droppedEntirely ||
          (deloopedCommitted.hadLoop &&
            (hasDominantTokenLoop(cleanCommitted) ||
              cleanCommitted.length - deloopedCommitted.text.length >= 24));
        if (isRunawayInputLoop) {
          inputLoopTriggeredTurnIds.add(turnId);
          clearProvisionalStateForTurn(turnId);
          translator.onInputRepetitionLoop?.(lane ?? 'all', turnId, cleanCommitted);
          noteSttRepetitionLoop(lane ?? 'all', turnId, { inputLoop: true });
          requestSttFinalizeForLoop(lane ?? 'all', turnId);
          return;
        }
        const langs = resolveLangPairForLane(lane);

        let liveGatheringSpeakerMeta:
          | {
              speakerId: string;
              speakerLabel: string;
              speakerColorIndex: number;
              speakerVoiceStatus: GatheringSpeakerProfile['voiceStatus'];
            }
          | undefined;
        if (
          gatheringMode &&
          speakerRegistry &&
          liveSpeakerId &&
          lane !== 'th'
        ) {
          const wasNewSpeaker = !speakerRegistry.getProfile(liveSpeakerId);
          const profile = speakerRegistry.ensureSpeaker(liveSpeakerId);
          if (wasNewSpeaker) {
            options.onGatheringSpeaker?.(profile);
          }
          liveGatheringSpeakerMeta = {
            speakerId: profile.speakerId,
            speakerLabel: profile.customName || profile.label,
            speakerColorIndex: profile.colorIndex,
            speakerVoiceStatus: profile.voiceStatus,
          };
        }

        // Confirmed-ASR barge-in: fire when finalized non-echo speech (>= minWords or
        // >= minChars, not matching active playback echo) arrives while TTS is active.
        const now = Date.now();
        const speakingTurnId = audioSequencer.speakingTurnId;
        const isOwnSpeakingTurn =
          speakingTurnId !== null && turnId === speakingTurnId;
        if (
          devConfig.bargeInEnabled &&
          speakingTurnId !== null &&
          isPlaybackActiveNow(now) &&
          !bargeInEmittedForTurnIds.has(turnId) &&
          !isOwnSpeakingTurn
        ) {
          const resolvedSourceLang =
            langs?.sourceLang ??
            detectPrimaryLanguage(cleanCommitted, params.partnerLang);
          const sameLanguageContinuation =
            speakingTurnId !== null &&
            isSimultaneousSpeechActive(now) &&
            resolvedSourceLang === turnSourceLangById.get(speakingTurnId);
          const { words, compactChars } =
            countConfirmedSpeechWordsAndChars(cleanCommitted);
          if (
            !sameLanguageContinuation &&
            (words >= devConfig.bargeInMinWords ||
              compactChars >= devConfig.bargeInMinChars) &&
            !isForeignOrNoiseHallucination(cleanCommitted, params.partnerLang)
          ) {
            const laneId: SonioxLaneId = lane ?? 'all';
            const windowStart = Math.max(0, now - BARGE_IN_ECHO_WINDOW_MS);
            const matchesEcho = devConfig.echoGuardEnabled
              ? echoTracker.echoScore('all', cleanCommitted, windowStart) >=
                  devConfig.bargeInMaxEchoScore ||
                echoTracker.shouldDropAsEcho(laneId, cleanCommitted, windowStart) ||
                echoTracker.shouldDropCrossLaneEcho(
                  laneId,
                  cleanCommitted,
                  windowStart
                )
              : false;
            if (!matchesEcho) {
              bargeInEmittedForTurnIds.add(turnId);
              options.onBargeIn?.({
                turnId: speakingTurnId,
                sourceLang: resolvedSourceLang,
                text: cleanCommitted,
              });
            }
          }
        }

        let emittedInputText = text;
        const effectiveMemory = getEffectiveSpeakerMemory();
        const correctedCommitted = applySpeakerMemoryCorrectionsToTranscript(
          committed,
          effectiveMemory,
          langs?.sourceLang
        );
        if (correctedCommitted !== committed) {
          const previousRawCommitted = committed.slice(
            0,
            Math.max(0, committed.length - text.length)
          );
          const previousCorrected = applySpeakerMemoryCorrectionsToTranscript(
            previousRawCommitted,
            effectiveMemory,
            langs?.sourceLang
          );
          if (correctedCommitted.startsWith(previousCorrected)) {
            emittedInputText = correctedCommitted.slice(previousCorrected.length);
          }
        }
        options.onInputTranscript(emittedInputText, turnId, {
          ...(langs ?? {}),
          ...(liveGatheringSpeakerMeta ?? {}),
          echoFiltered: true,
        });
        translator.onInputTranscriptEmitted?.(lane ?? 'all', turnId, langs);
      },
      onProvisionalTranscript: (text, turnId, lane) => {
        emitProvisionalCaption(text, turnId, lane);
      },
      onDispatchTurn: (turn, turnId, lane) => {
        if (closed || isAborted()) return;
        clearFinalizeTimer();
        awaitingFinalizeAck = false;
        awaitingFinalizeEmitEmpty = false;
        dispatchValidatedTurn(turn, turnId, lane);
      },
      onEmptyTurnComplete: (turnId, lane, meta) => {
        if (isAborted()) return;
        clearProvisionalStateForTurn(turnId);
        inputLoopTriggeredTurnIds.delete(turnId);
        earlyCompletedInputLoopTurnIds.delete(turnId);
        notedRepetitionLoopTurnIds.delete(turnId);
        const laneLanguages = resolveLangPairForLane(lane);
        const sourceLang = meta?.sourceLang ?? laneLanguages?.sourceLang;
        const targetLang = meta?.targetLang ?? laneLanguages?.targetLang;
        if (sourceLang && !turnSourceLangById.has(turnId)) {
          turnSourceLangById.set(turnId, sourceLang);
        }
        if (targetLang && !turnTargetLangById.has(turnId)) {
          turnTargetLangById.set(turnId, targetLang);
        }
        if (meta?.dropReason) {
          attachTurnTelemetry(turnId, { dropReason: meta.dropReason });
        }
        markServerKnownTurn(turnId);
        translator.onTurnDropped?.(lane, turnId);
        emitTurnComplete(true, turnId);
      },
      onTurnDiscarded: (turnId, lane) => {
        clearProvisionalStateForTurn(turnId);
        inputLoopTriggeredTurnIds.delete(turnId);
        earlyCompletedInputLoopTurnIds.delete(turnId);
        notedRepetitionLoopTurnIds.delete(turnId);
        markServerTurnInactive(turnId);
        translator.onTurnDropped?.(lane, turnId);
      },
      onLaneIdle: (lane) => {
        translator.onLaneIdle?.(lane);
        notifySttTurnIdleIfIdle();
      },
      onEchoDropped: (turn, turnId, lane) => {
        clearProvisionalStateForTurn(turnId);
        inputLoopTriggeredTurnIds.delete(turnId);
        earlyCompletedInputLoopTurnIds.delete(turnId);
        notedRepetitionLoopTurnIds.delete(turnId);
        const langs = resolveLangPairForLane(lane);
        turnMetaById.set(turnId, {
          ...(langs ?? {}),
          echoFiltered: true,
        });
        markEchoDrop(turnId);
        translator.onEchoDropped?.(lane, turnId);
        console.info(
          `[UnifiedLiveBridge] Dropped speaker echo (${lane}, turn ${turnId}, ${turn.text.length} chars).`
        );
        emitDroppedTurnTelemetry(turn, turnId, 'echo');
        // In manual mode, if captions were held during playback drain and dropped as echo,
        // SonioxLanguageLaneRouter skips onEmptyTurnComplete; settle turnId cleanly so the
        // client's finishing-turn wait never stalls. In auto mode, an unheld dropped caption
        // emits onEmptyTurnComplete synchronously right after this callback (cleaning maps via
        // emitComplete); held echo fragments never emit turnComplete, so drop their per-turn
        // state here or it would grow unbounded across a long session.
        queueMicrotask(() => {
          if (closed || isAborted()) return;
          if (params.turnMode === 'manual') {
            if (echoDroppedTurnIds.has(turnId)) {
              emitTurnComplete(true, turnId);
            }
            return;
          }
          if (echoDroppedTurnIds.has(turnId)) {
            turnMetaById.delete(turnId);
            turnSourceLangById.delete(turnId);
            turnTargetLangById.delete(turnId);
            turnTelemetryById.delete(turnId);
            committedInputTextByTurnId.delete(turnId);
            bargeInEmittedForTurnIds.delete(turnId);
            echoDroppedTurnIds.delete(turnId);
            polishOutcomeByTurn.delete(turnId);
            guardrailReasonByTurn.delete(turnId);
            clauseSealsByTurn.delete(turnId);
            echoTracker.forget(turnId);
          }
        });
      },
    },
  });

  const getManualFinalizeFallbackMs = () =>
    devOverrides.manualFinalizeFallbackMs !== undefined
      ? devConfig.manualFinalizeFallbackMs
      : options.manualFinalizeFallbackMs ?? SONIOX_MANUAL_FINALIZE_FALLBACK_MS;

  const armFinalizeTimer = (emitEmptyIfMissing: boolean) => {
    clearFinalizeTimer();
    finalizeTimer = setTimeout(() => {
      finalizeTimer = null;
      awaitingFinalizeAck = false;
      awaitingFinalizeEmitEmpty = false;
      if (closed || isAborted()) return;
      laneRouter.forceFlush(emitEmptyIfMissing);
    }, getManualFinalizeFallbackMs());
  };

  const pushOriginalSonioxMessage = (msg: SonioxStreamMessage) => {
    if (closed || isAborted()) return;
    provisionalFrameSeq += 1;
    const currentFrameSeq = provisionalFrameSeq;
    const routed = laneRouter.pushMessage(msg);

    if (typeof routed.finalAudioProcMs === 'number') {
      sttSession.noteFinalAudioProcMs(routed.finalAudioProcMs);
    }
    noteSttProcLag();

    if (routed.error) {
      console.error('[UnifiedLiveBridge] Upstream error:', routed.error);
      options.onRuntimeError(routed.error);
      sttSession.terminateActiveSocket();
      return;
    }

    // Clear stale provisional captions if Soniox retracted non-final tokens without finalizing
    if (
      Array.isArray(msg.tokens) &&
      !routed.receivedFinalizeAck &&
      !awaitingFinalizeAck &&
      provisionalStateByKey.size > 0
    ) {
      const staleEntries: Array<{ turnId: number; lane?: SonioxLaneId }> = [];
      for (const state of provisionalStateByKey.values()) {
        if (state.lastSeenFrameSeq < currentFrameSeq) {
          staleEntries.push({ turnId: state.turnId, lane: state.lane });
        }
      }
      for (const stale of staleEntries) {
        emitProvisionalCaption('', stale.turnId, stale.lane);
      }
    }

    if (routed.hadInputDelta && awaitingFinalizeAck) {
      armFinalizeTimer(awaitingFinalizeEmitEmpty);
    }

    if (routed.completedTurn) {
      awaitingFinalizeAck = false;
      awaitingFinalizeEmitEmpty = false;
      clearFinalizeTimer();
    }

    if (!routed.completedTurn && routed.receivedFinalizeAck) {
      const wasAwaitingFinalize = awaitingFinalizeAck;
      const shouldEmitEmpty = awaitingFinalizeAck && awaitingFinalizeEmitEmpty;
      awaitingFinalizeAck = false;
      awaitingFinalizeEmitEmpty = false;
      clearFinalizeTimer();
      if (shouldEmitEmpty) {
        laneRouter.handleMissingTurn(true);
      } else if (wasAwaitingFinalize && laneRouter.hasPendingHold()) {
        laneRouter.flushPendingNow();
      }
    }
  };

  const handleSonioxMessage = (msg: SonioxStreamMessage): void => {
    if (closed || isAborted()) return;
    noteSttProcLag();
    if (translator.handleRawSttMessage) {
      translator.handleRawSttMessage(msg, pushOriginalSonioxMessage);
      return;
    }
    pushOriginalSonioxMessage(msg);
  };

  const flushRouterBeforeSocketSwap = (): void => {
    clearFinalizeTimer();
    const shouldEmitEmpty = awaitingFinalizeAck && awaitingFinalizeEmitEmpty;
    awaitingFinalizeAck = false;
    awaitingFinalizeEmitEmpty = false;
    // Flush pending turns AND cancel any coalescer hold timers immediately so stale
    // timers can never outlive the socket swap and burst multiple turns at once.
    laneRouter.flushBeforeSocketSwap(shouldEmitEmpty);
    for (const state of Array.from(provisionalStateByKey.values())) {
      emitProvisionalCaption('', state.turnId, state.lane);
    }
    clearAllProvisionalState();
  };

  let sessionCountersEmitted = false;
  const emitSessionCountersOnce = (): void => {
    if (sessionCountersEmitted) return;
    sessionCountersEmitted = true;
    recordUsageSessionCounters(telemetrySid, usageStats);
    emitUsageTelemetry('session_counters', {
      sid: telemetrySid,
      ...formatUsageCountersForTelemetry(usageStats),
    });
  };

  const cleanupAll = (): void => {
    emitSessionCountersOnce();
    clearFinalizeTimer();
    if (simultaneousEchoResumeTimer) {
      clearTimeout(simultaneousEchoResumeTimer);
      simultaneousEchoResumeTimer = null;
    }
    simultaneousEchoHoldUntilAt = 0;
    clearAllProvisionalState();
    translator.dispose();
    laneRouter.dispose();
    sonioxTtsClient?.close();
    audioSequencer.reset();
    echoTracker.reset();
    pcmRingBuffer?.clear();
    if (voiceManager) {
      void voiceManager.cleanupAll().catch(() => {
        // Best-effort ephemeral cloned voice deletion
      });
    }
    clearAllAgentTextState();
    cancelledAudioTurnIds.clear();
    turnSourceLangById.clear();
    turnTargetLangById.clear();
    turnMetaById.clear();
    turnTelemetryById.clear();
    turnOutputTextById.clear();
    serverCompletedTurnIds.clear();
    committedInputTextByTurnId.clear();
    inputLoopTriggeredTurnIds.clear();
    earlyCompletedInputLoopTurnIds.clear();
    notedRepetitionLoopTurnIds.clear();
    recentRepetitionLoopTimestamps.length = 0;
    bargeInEmittedForTurnIds.clear();
    echoDroppedTurnIds.clear();
    polishOutcomeByTurn.clear();
    guardrailReasonByTurn.clear();
    clauseSealsByTurn.clear();
    laneTtsFirstAudioBarrier.clear();
    recentSpokenOutputs.length = 0;
    clientPlaybackActiveUntilAt = 0;
    knownServerTurnIds.clear();
    activeServerTurnIds.clear();
    actionableLogLastAt.clear();
  };

  const translatorWithIdle = translator as LiveTurnTranslator & {
    isFastCoordinatorIdle?: () => boolean;
  };
  const sttSessionHandlers = {
    onMessage: handleSonioxMessage,
    onHealthEvent: emitHealthEvent,
    onRuntimeError: (message: string) => {
      if (!closed && !isAborted()) {
        options.onRuntimeError(message);
      }
    },
    onRuntimeClose: (code: number, reason: string) => {
      if (closed) return;
      closed = true;
      laneRouter.abortOnClose();
      cleanupAll();
      options.onRuntimeClose(code, reason);
    },
    onKeepaliveTick: () => {
      if (!closed && !isAborted()) {
        noteSttProcLag();
        translator.emitTurnProgressTick();
      }
    },
    isRouterIdle: () =>
      !laneRouter.hasPendingText() &&
      !laneRouter.hasPendingHold() &&
      !awaitingFinalizeAck &&
      translatorWithIdle.isFastCoordinatorIdle?.() !== false,
    isPlaybackOrAgentTextActive: () =>
      isPlaybackActiveNow() || agentTextSentCharsByTurn.size > 0,
    isPlaybackAudioActive: () => isPlaybackActiveNow(),
    onBeforeAsrStallSwap: () => {
      flushRouterBeforeSocketSwap();
      settleAllAgentTextTurns();
    },
    onBeforeSocketCommit: (
      reason:
        | 'asr_stall'
        | 'memory_refresh'
        | 'session_rotation'
        | 'periodic-session-refresh'
    ) => {
      if (
        reason === 'asr_stall' ||
        reason === 'periodic-session-refresh' ||
        reason === 'session_rotation'
      ) {
        usageStats.sttRotations += 1;
      }
      if (reason === 'memory_refresh') {
        clearAllProvisionalState();
      } else {
        flushRouterBeforeSocketSwap();
        if (
          reason === 'asr_stall' ||
          reason === 'periodic-session-refresh'
        ) {
          settleAllAgentTextTurns();
          clearAllAgentTextState();
          translator.onSttStreamReset?.(reason);
        }
      }
      pcmRingBuffer?.clear();
    },
    onSessionRotated: () => {
      clearAllProvisionalState();
      sonioxTtsClient?.recycleIfIdleAndDirtyOrAged();
    },
    onSttReconnect: () => {
      usageStats.sttReconnects += 1;
      const cause =
        (
          sttSession as unknown as {
            getLastSttReconnectCause?: () => string | null;
          }
        ).getLastSttReconnectCause?.() ?? 'socket_close';
      emitActionableStdoutLog(
        `stt_reconnect:${cause}`,
        `[UnifiedLiveBridge] stt_reconnect sid=${telemetrySid ?? 'unknown'} cause=${cause}`
      );
    },
  };
  sttSession.start(sttSessionHandlers);

  if (
    !isTextOnly &&
    Object.keys(persistentFaceToFaceVoices).length > 0
  ) {
    // Persistent cloned voices are usable on turn #1; warm the TTS socket now
    // so the first turn never pays the Soniox TTS handshake cost.
    getOrCreateSonioxTtsClient().prewarm();
  }

  const triggerFinalize = (emitEmptyIfMissing: boolean) => {
    if (closed || isAborted()) {
      return;
    }
    // During STT recycle/reconnect the active socket may be temporarily unavailable
    // and `sendFinalize()` can return false. Never drop the finalize request: always
    // arm the fallback flush timer and mark the lane pending so Done / audioStreamEnd
    // still settles the turn instead of hanging the client.
    const sent = sttSession.sendFinalize();
    awaitingFinalizeAck = true;
    awaitingFinalizeEmitEmpty = emitEmptyIfMissing;
    laneRouter.markPendingFlush();
    armFinalizeTimer(emitEmptyIfMissing);
    if (!sent) {
      console.warn(
        '[UnifiedLiveBridge] Finalize could not be sent immediately (STT socket unavailable); armed fallback flush timer.'
      );
    }
  };

  const onSttPcmSent = (
    payload: Buffer,
    now: number,
    telemetry?: LiveBinaryAudioFrameTelemetry
  ): void => {
    if (!pcmRingBuffer) return;
    pcmRingBuffer.pushPcm(payload, {
      playbackActive:
        isPlaybackActiveNow(now) ||
        Boolean(telemetry?.isPlaybackActive) ||
        (devConfig.echoGuardEnabled && echoTracker.isEchoRisk('all', now)),
      ...(telemetry ? { telemetry } : {}),
    });
  };

  const sendAudioBase64Safe = (
    base64Pcm: string,
    telemetry?: LiveBinaryAudioFrameTelemetry
  ): void => {
    if (closed || isAborted()) return;
    // Keep every accepted base64 audio chunk (and any re-encoded JSON
    // envelope) safely below the Soniox hard 2,097,144-byte ceiling.
    if (base64Pcm.length > MAX_LIVE_WS_BASE64_AUDIO_CHARS) return;
    const base64Padding = base64Pcm.endsWith('==')
      ? 2
      : base64Pcm.endsWith('=')
        ? 1
        : 0;
    const estimatedDecodedBytes =
      Math.floor(base64Pcm.length / 4) * 3 - base64Padding;
    if (estimatedDecodedBytes > MAX_LIVE_WS_BINARY_AUDIO_BYTES) return;
    const onPcmSent = telemetry
      ? (payload: Buffer, now: number): void =>
          onSttPcmSent(payload, now, telemetry)
      : onSttPcmSent;
    sttSession.sendAudioBase64(base64Pcm, onPcmSent);
  };

  const sendAudioPcm16Safe = (
    pcm: Buffer,
    telemetry?: LiveBinaryAudioFrameTelemetry
  ): void => {
    if (closed || isAborted()) return;
    if (pcm.length <= 0) return;
    if (pcm.length > MAX_LIVE_WS_BINARY_AUDIO_BYTES) return;
    if (typeof sttSession.sendAudioPcm16 === 'function') {
      sttSession.sendAudioPcm16(
        pcm,
        telemetry
          ? (payload: Buffer, now: number): void =>
              onSttPcmSent(payload, now, telemetry)
          : onSttPcmSent
      );
    } else {
      // Only reachable if effectiveStt resolves to a delegated/Gemini session.
      sendAudioBase64Safe(pcm.toString('base64'), telemetry);
    }
  };

  const controller: SonioxLiveBridgeController = {
    get model() {
      return translator.modelName;
    },
    sendAudioBase64: sendAudioBase64Safe,
    sendAudioPcm16: sendAudioPcm16Safe,
    sendAudioBuffer: sendAudioPcm16Safe,
    onActivityEnd: () => {
      triggerFinalize(true);
    },
    onAudioStreamEnd: () => {
      if (closed || isAborted()) return;
      if (laneRouter.hasPendingText()) {
        triggerFinalize(false);
      } else if (laneRouter.hasPendingHold()) {
        laneRouter.flushPendingNow();
      }
    },
    onToneUpdate: (nextTone: ToneRegister) => {
      if (closed || currentTone === nextTone) return;
      currentTone = nextTone;
      translator.onToneUpdate?.(nextTone);
    },
    onGenderUpdate: (
      nextEnGender: SpeakerGender,
      nextThGender: SpeakerGender
    ) => {
      if (
        closed ||
        (currentEnGender === nextEnGender && currentThGender === nextThGender)
      ) {
        return;
      }
      currentEnGender = nextEnGender;
      currentThGender = nextThGender;
      translator.onGenderUpdate?.(nextEnGender, nextThGender);
    },
    onVoiceOutputUpdate: (muted: boolean) => {
      const nextTextOnly = Boolean(muted);
      if (isTextOnly === nextTextOnly) return;
      isTextOnly = nextTextOnly;
      usageStats.voiceOutputToggles += 1;
      translator.onVoiceOutputUpdate?.(nextTextOnly);
      if (
        !nextTextOnly &&
        gatheringMode &&
        gatheringAutoClone &&
        voiceManager &&
        speakerRegistry &&
        !closed &&
        !isAborted()
      ) {
        for (const ready of speakerRegistry.getCloneReadySpeakers()) {
          maybeStartSpeakerVoiceClone(
            ready.speakerId,
            ready.enrollmentPcm,
            ready.sampleRate
          );
        }
      }
      if (
        !nextTextOnly &&
        faceToFaceAutoClone &&
        faceToFaceVoiceTracker &&
        !closed &&
        !isAborted()
      ) {
        for (const pending of faceToFaceVoiceTracker.getPendingCloneSlots()) {
          if (persistentFaceToFaceVoices[pending.slot]) continue;
          maybeStartFaceToFaceVoiceClone(
            pending.slot,
            pending.enrollmentPcm,
            pending.sampleRate
          );
        }
      }
    },
    onContextSeed: (
      turns: ContextMessage[],
      seedOptions?: { replaceLiveTurns?: boolean }
    ) => {
      if (closed) return;
      const hadContext = contextTracker.getRecent(1).length > 0;
      const replaceLiveTurns = seedOptions?.replaceLiveTurns === true;
      const seeded = replaceLiveTurns
        ? contextTracker.replace(turns)
        : contextTracker.seed(turns);
      if (replaceLiveTurns && hadContext) {
        sttSession.requestFreshRotation?.('loop_recovery');
      }
      translator.onContextSeed?.(turns, hadContext, seeded);
    },
    onCancelPlayback: (turnId?: number) => {
      if (closed) return;
      // Cancellation marks the end of audible playback; keep a short 800ms acoustic
      // echo-risk window after it so immediate speaker echo still trips the breaker.
      lastPlaybackEndAt = Date.now();
      if (typeof turnId === 'number' && turnId > 0) {
        // Scope cleanup to the cancelled turn so concurrent/queued turns keep
        // their agent_text echo-suppression offsets and ended markers intact.
        // Flush ONLY already-played unsent text with end_of_segment=true (when
        // closing the last open turn); drop all unplayed future words.
        const lastPlayedChars =
          agentTextLastPlayedCharsByTurn.get(turnId) ?? 0;
        closeAgentTextTurnWithFlush(turnId, lastPlayedChars);
      } else {
        clearAllAgentTextCleanupTimers();
        const openIds = Array.from(agentTextSentCharsByTurn.keys()).filter(
          (id) => !agentTextEndedTurns.has(id)
        );
        if (openIds.length === 1) {
          const onlyOpenId = openIds[0]!;
          const lastPlayedChars =
            agentTextLastPlayedCharsByTurn.get(onlyOpenId) ?? 0;
          closeAgentTextTurnWithFlush(onlyOpenId, lastPlayedChars);
        } else if (openIds.length > 1) {
          for (let index = 0; index < openIds.length; index++) {
            const id = openIds[index]!;
            const isLast = index === openIds.length - 1;
            const text =
              turnOutputTextById.get(id) ?? agentTextLastTextByTurn.get(id) ?? '';
            const sentChars = agentTextSentCharsByTurn.get(id) ?? 0;
            const lastPlayed = snapAgentTextOffsetGraphemeSafeFloor(
              text,
              agentTextLastPlayedCharsByTurn.get(id) ?? 0
            );
            const flushText =
              text.length > 0 && lastPlayed > sentChars
                ? text.slice(sentChars, lastPlayed)
                : '';
            markAgentTextEnded(id);
            if (isLast) {
              sendAgentText(flushText, true);
            } else if (flushText) {
              sendAgentText(flushText, false);
            }
            clearAgentTextTurnMaps(id);
          }
          agentTextSentCharsByTurn.clear();
          agentTextLastPlayedCharsByTurn.clear();
          agentTextLastTextByTurn.clear();
          turnCharStartTimesMsByTurnId.clear();
          turnCharTimestampStreamStateByTurnId.clear();
          turnEmittedAudioMsByTurnId.clear();
          clientPlaybackEndedTurnIds.clear();
          clientProgressSeenTurns.clear();
          serverCompletedTurnIds.clear();
        }
        agentTextLastPlayedCharsByTurn.clear();
        agentTextLastTextByTurn.clear();
        turnCharStartTimesMsByTurnId.clear();
        turnCharTimestampStreamStateByTurnId.clear();
        turnEmittedAudioMsByTurnId.clear();
        clientPlaybackEndedTurnIds.clear();
        clientProgressSeenTurns.clear();
        serverCompletedTurnIds.clear();
      }
      translator.onCancelPlayback(turnId);
      sttSession.requestFreshRotation?.('loop_recovery');
    },
    onPlaybackProgress: (event: LivePlaybackProgressEvent) => {
      handlePlaybackProgress(event);
    },
    updatePartnerProfile: (profile: PartnerProfile | null) => {
      if (closed) return;
      const next = profile ?? undefined;
      if (JSON.stringify(next) === JSON.stringify(currentPartnerProfile)) return;
      currentPartnerProfile = next;
      params.partnerProfile = next;
      translator.onPartnerProfileUpdate?.(profile);
      sttSession.scheduleMemoryRefresh();
    },
    onPlaybackState: (event: ClientPlaybackStateEvent) => {
      if (closed) return;
      const now = Date.now();
      if (event.state === 'started') {
        const startsInMs =
          typeof event.startsInMs === 'number' &&
          Number.isFinite(event.startsInMs)
            ? event.startsInMs
            : 0;
        const remainingMs =
          typeof event.remainingMs === 'number' &&
          Number.isFinite(event.remainingMs)
            ? event.remainingMs
            : 2_000;
        clientPlaybackActiveUntilAt = Math.max(
          clientPlaybackActiveUntilAt,
          now + startsInMs + remainingMs
        );
        echoTracker.noteClientPlaybackStarted({
          turnId: event.turnId,
          remainingMs: event.remainingMs,
          hardwareTailMs: event.hardwareTailMs,
          startsInMs: event.startsInMs,
        });
      } else if (event.state === 'ended') {
        lastPlaybackEndAt = now;
        const hasNewerActiveOrQueuedTurns = hasActiveStreamingOrQueuedTurns();
        if (!hasNewerActiveOrQueuedTurns) {
          clientPlaybackActiveUntilAt = 0;
        }
        if (
          event.turnId !== undefined &&
          clientProgressSeenTurns.has(event.turnId) &&
          !agentTextEndedTurns.has(event.turnId)
        ) {
          // Client already reported fine-grained playback_progress: an early
          // playbackState ended (barge-in/stop) must only flush actually-played
          // chars, never resolveAgentTextTargetChars' full-text audioEnded path.
          const lastPlayedChars =
            agentTextLastPlayedCharsByTurn.get(event.turnId) ?? 0;
          closeAgentTextTurnWithFlush(event.turnId, lastPlayedChars);
          clientPlaybackEndedTurnIds.add(event.turnId);
        } else if (event.turnId !== undefined) {
          handlePlaybackProgress({
            turnId: event.turnId,
            audioEnded: true,
          });
        } else if (!hasNewerActiveOrQueuedTurns) {
          handlePlaybackProgress({ audioEnded: true });
        }
        // A turn-less ended frame must not close unrelated newer simultaneous
        // turns that are still streaming or queued for playback.
        echoTracker.noteClientPlaybackEnded({
          turnId: event.turnId,
          hardwareTailMs: event.hardwareTailMs,
        });
        notifySttTurnIdleIfIdle();
      }
    },
    updateMemory: (update: SanitizedMemoryUpdate) => {
      if (closed) return;
      let needsSttRefresh = false;
      let needsTranslatorUpdate = false;
      if (
        typeof update.simultaneousSpeech === 'boolean' &&
        update.simultaneousSpeech !== currentSimultaneousSpeech
      ) {
        currentSimultaneousSpeech = update.simultaneousSpeech;
        // Hot-apply without recycling the STT WebSocket.
        needsTranslatorUpdate = true;
        if (
          currentSimultaneousSpeech &&
          isSonioxDirectOrPolish &&
          !isTextOnly
        ) {
          getOrCreateSonioxTtsClient().prewarm();
        }
      }
      let correctionsChanged = false;
      if (update.speakerMemory) {
        const speakerMemoryChanged =
          JSON.stringify(update.speakerMemory) !==
          JSON.stringify(currentSpeakerMemory);
        if (speakerMemoryChanged) {
          correctionsChanged =
            JSON.stringify(update.speakerMemory.corrections ?? []) !==
            JSON.stringify(currentSpeakerMemory.corrections ?? []);
          currentSpeakerMemory = update.speakerMemory;
          needsSttRefresh = true;
          needsTranslatorUpdate = true;
        }
      }
      if (
        update.sessionGlossary !== undefined &&
        update.sessionGlossary !== currentSessionGlossary
      ) {
        currentSessionGlossary = update.sessionGlossary;
        needsSttRefresh = true;
        needsTranslatorUpdate = true;
      }
      if (update.scenePreset && update.scenePreset !== currentScenePreset) {
        currentScenePreset = update.scenePreset;
        needsSttRefresh = true;
        needsTranslatorUpdate = true;
      }
      if (update.pausePacing && update.pausePacing !== currentPausePacing) {
        currentPausePacing = update.pausePacing;
        laneRouter.setPausePacing(currentPausePacing);
        needsSttRefresh = true;
      }
      if (needsTranslatorUpdate) {
        translator.onMemoryUpdate?.(update);
      }
      if (needsSttRefresh) {
        sttSession.scheduleMemoryRefresh();
      }
      if (correctionsChanged) {
        sttSession.requestFreshRotation?.('loop_recovery');
      }
    },
    updateAmbient: (update: SanitizedAmbientUpdate) => {
      if (closed) return;
      let simultaneousStateChanged = false;
      if (typeof update.ambientNoisy === 'boolean') {
        currentAmbientNoisy = update.ambientNoisy;
        sttSession.updateAmbientNoisy(currentAmbientNoisy);
      }
      if (typeof update.outputIsolated === 'boolean') {
        if (currentOutputIsolated !== update.outputIsolated) {
          currentOutputIsolated = update.outputIsolated;
          simultaneousStateChanged = true;
        }
        if (update.outputIsolated && simultaneousEchoHoldUntilAt > 0) {
          clearSimultaneousEchoHold();
          simultaneousStateChanged = true;
        }
      }
      if (typeof update.aecActive === 'boolean') {
        const changed = currentAecActive !== update.aecActive;
        currentAecActive = update.aecActive;
        if (changed) {
          usageStats.aecFlips += 1;
          simultaneousStateChanged = true;
          if (!currentAecActive) {
            console.info(
              '[UnifiedLiveBridge] Client reported AEC inactive; maintaining strict server-side echo protection.'
            );
          }
        }
      }
      if (simultaneousStateChanged) {
        translator.onDevConfigUpdate?.(devConfig, devConfig);
      }
    },
    updateGatheringSpeaker: (update: SanitizedGatheringSpeakerUpdate) => {
      if (closed || isAborted() || !gatheringMode || !speakerRegistry) return;
      const updated = speakerRegistry.applyUserUpdate(update.speakerId, {
        ...(update.customName !== undefined
          ? { customName: update.customName }
          : {}),
        ...(update.gender !== undefined ? { gender: update.gender } : {}),
      });
      options.onGatheringSpeaker?.(updated);
    },
    updateDevConfig: (
      nextOverrides: Partial<ServerDevConfig>
    ): LiveDevConfigUpdateResult => {
      const sanitized = sanitizeServerDevConfig(nextOverrides);
      const nextResolvedRaw = resolveServerDevConfig(sanitized);
      const pendingRestartKeys: string[] = [];
      const appliedOverrides: Partial<ServerDevConfig> = { ...sanitized };
      const appliedResolved: ServerDevConfig = { ...nextResolvedRaw };
      const writableAppliedOverrides = appliedOverrides as unknown as Record<
        string,
        unknown
      >;
      const writableAppliedResolved = appliedResolved as unknown as Record<
        string,
        unknown
      >;

      for (const key of SERVER_SESSION_ONLY_KEYS) {
        if (nextResolvedRaw[key] !== initialSessionDevConfig[key]) {
          pendingRestartKeys.push(key);
        }
        writableAppliedResolved[key] = initialSessionDevConfig[key];
        if (
          Object.prototype.hasOwnProperty.call(initialSessionDevOverrides, key)
        ) {
          writableAppliedOverrides[key] = initialSessionDevOverrides[key];
        } else {
          delete writableAppliedOverrides[key];
        }
      }

      if (closed) {
        return {
          appliedDevConfig: { ...appliedOverrides },
          pendingRestartKeys,
        };
      }

      const prevDevConfig = devConfig;
      const prevMaxEndpointOverride =
        devOverrides.maxEndpointDelayMs !== undefined
          ? prevDevConfig.maxEndpointDelayMs
          : undefined;
      const nextMaxEndpointOverride =
        appliedOverrides.maxEndpointDelayMs !== undefined
          ? appliedResolved.maxEndpointDelayMs
          : undefined;

      devOverrides = appliedOverrides;
      devConfig = appliedResolved;

      // Update runtime subsystems in place
      echoTracker.updateTuning({
        tailMs: devConfig.echoTailMs,
        dropMinScore: devConfig.echoDropMinScore,
      });

      const nextSplit = resolveSplitOnSpeakerChange(devConfig);
      laneRouter.updateDevConfig({
        laneIdleFlushMs:
          devOverrides.laneIdleFlushMs !== undefined
            ? devConfig.laneIdleFlushMs
            : null,
        coalesceTuning: buildCoalesceTuning(devOverrides, devConfig),
        echoGuardEnabled: devConfig.echoGuardEnabled,
        splitOnSpeakerChange: nextSplit.enabled,
        splitOnSpeakerChangeAllLanes: nextSplit.allLanes,
      });

      speakerRegistry?.setCloneMinSpeechMs(devConfig.cloneMinSpeechMs);
      faceToFaceVoiceTracker?.setCloneMinSpeechMs(devConfig.cloneMinSpeechMs);

      if (sonioxTtsClient) {
        sonioxTtsClient.setPcmCoalesceMaxWaitMs(
          devOverrides.ttsPcmCoalesceMaxWaitMs !== undefined
            ? devConfig.ttsPcmCoalesceMaxWaitMs
            : options.ttsPcmCoalesceMaxWaitMs ??
              DEFAULT_TTS_PCM_COALESCE_MAX_WAIT_MS
        );
      }

      translator.onDevConfigUpdate?.(prevDevConfig, devConfig);

      const sttStartConfigChanged =
        prevMaxEndpointOverride !== nextMaxEndpointOverride ||
        prevDevConfig.languageHintsStrict !== devConfig.languageHintsStrict;
      if (sttStartConfigChanged) {
        sttSession.scheduleMemoryRefresh();
      }

      return {
        appliedDevConfig: { ...devOverrides },
        pendingRestartKeys,
      };
    },
    getAppliedDevConfig: () => ({ ...devOverrides }),
    getSttRegion: () => getCurrentSttRegion(),
    getUsageStats: () => {
      recordUsageSessionCounters(telemetrySid, usageStats);
      return {
        ...usageStats,
        gatheringSpeakers: speakerRegistry
          ? speakerRegistry.getAllProfiles().length
          : 0,
      };
    },
    close: () => {
      if (closed) return;
      closed = true;
      cleanupAll();
      sttSession.close();
    },
  };
  return attachBinaryAudioSupport(controller, {
    binaryAudio: binaryAudioRequested,
    sampleRate: inputSampleRate,
    isClosed: () => closed || isAborted(),
  });
}
