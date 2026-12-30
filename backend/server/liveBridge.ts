import type http from 'http';
import { createHash, randomBytes } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import type {
  ContextMessage,
  GatheringSpeakerProfile,
  LanguageCode,
  LiveDirection,
  LiveHealthEvent,
  LiveModelId,
  LivePausePacing,
  LiveScenePreset,
  LiveSttBackend,
  LiveTtsBackend,
  LiveTurnTelemetry,
  PartnerLanguage,
  PartnerProfile,
  SpeakerGender,
  SpeakerMemory,
  ToneRegister,
} from './shared/types/translator.ts';
import type { ServerDevConfig } from './shared/utils/devSettings.ts';
import {
  DEFAULT_LIVE_MODEL,
  DEFAULT_LIVE_TTS,
  getLiveModelSpec,
  isLiveModelId,
  isLiveTtsBackend,
  parseLiveModel,
  parseLiveTts,
} from './shared/utils/liveModels.ts';
import {
  DEFAULT_LIVE_STT,
  getLiveSttSpec,
  parseLiveStt,
} from './shared/utils/liveSttModels.ts';
import {
  LiveSessionProtocolGuard,
  sanitizeDevConfigUpdateFrame,
  sanitizeGatheringSpeakerUpdateFrame,
  sanitizeSessionInitFrame,
  type ClientLiveFrame,
  type LiveTurnMode,
  type SanitizedGatheringSpeakerUpdate,
} from './shared/utils/liveProtocolLogic.ts';
import { safeWsSend } from './shared/utils/requestResilience.ts';
import { isSonioxLiveEnabled } from './shared/utils/sonioxLiveLogic.ts';
import { parseSpeakerMemoryFromQuery } from './shared/utils/speakerMemoryLogic.ts';
import { sanitizeClonedVoiceId } from './savedVoicesStore.ts';
import { isAnthropicConfigured } from './anthropicClient.ts';
import { isGeminiConfigured } from './geminiClient.ts';
import { isOpenRouterConfigured } from './openrouterClient.ts';
import {
  WebSocketConnectionGuard,
  encodeLiveBinaryTtsFrame,
  getTrustedClientIpFromRequest,
  isServerProduction,
  parseLiveBinaryAudioFrame,
  validateLiveWsUpgradeHeaders,
  validateLiveWsUpgradeOrigin,
  wsRawDataToUtf8,
} from './httpSecurity.ts';
import {
  defaultMetricsRegistry,
  metricsLanguagePair,
} from './metrics.ts';
import type {
  LiveBargeInEvent,
  LiveDevConfigUpdateResult,
  LiveGuardrailEvent,
  LiveInputTranscriptMeta,
  LiveTurnCompleteMeta,
  SonioxLiveBridgeController,
} from './liveBridgeTypes.ts';
import { connectUnifiedLiveBridge } from './unifiedLiveBridge.ts';
import {
  emitUsageTelemetry,
  type UsageSessionStats,
} from './shared/utils/usageTelemetry.ts';

const WS_MAX_PAYLOAD_BYTES = 512 * 1024;
const MAX_CONCURRENT_LIVE_SESSIONS = 100;
const MAX_CONCURRENT_LIVE_SESSIONS_PER_IP = 8;
export const MAX_CLIENT_WS_AUDIO_BUFFERED_BYTES = 288_000;
const CLIENT_AUDIO_DROP_HEALTH_THROTTLE_MS = 5_000;
const AUTO_LIVE_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
// Hard session-age kills are disabled by default (0): upstream STT/session
// rotation handles freshness transparently without interrupting the owner's
// conversation. Env overrides (ms) remain available if ever needed.
const AUTO_LIVE_MAX_SESSION_AGE_MS = 0;
const MANUAL_LIVE_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const MANUAL_LIVE_MAX_SESSION_AGE_MS = 0;
const SESSION_INIT_WAIT_MS = 1_500;
const CLIENT_PING_INTERVAL_MS = 25_000;
const BINARY_AUDIO_REJECT_LOG_THROTTLE_MS = 5_000;
const BINARY_AUDIO_RATE_LIMIT_HEALTH_THROTTLE_MS = 5_000;
const MAX_TRACKED_TURN_METRICS = 256;
const LIVE_UPGRADE_RATE_LIMIT_PER_IP = 180;
const LIVE_UPGRADE_RATE_WINDOW_MS = 60_000;
const MAX_PENDING_GATHERING_SPEAKER_UPDATES = 32;
const MAX_PENDING_PRE_READY_CONTROL_FRAMES = 64;
const LIVE_PARAM_WARNING_TRUNCATE_CHARS = 48;
const SUPERSEDED_SOCKET_TERMINATE_GRACE_MS = 250;
const LIVE_RX_SILENCE_RMS_THRESHOLD = 0.0012;
const LIVE_ACTIONABLE_LOG_RATE_LIMIT_MS = 2_000;
const CLIENT_INSTANCE_ID_RE = /^[a-zA-Z0-9._-]{8,64}$/;
const WS_CLOSE_NORMAL = 1000;
const WS_CLOSE_GOING_AWAY = 1001;
const WS_CLOSE_POLICY_VIOLATION = 1008;
const WS_CLOSE_INTERNAL_ERROR = 1011;
const PRE_READY_CONTROL_TYPES = new Set<string>([
  'toneUpdate',
  'genderUpdate',
  'voiceOutputUpdate',
  'contextSeed',
  'memoryUpdate',
  'ambientUpdate',
  'partner_profile',
  'cancelPlayback',
  'playbackState',
  'playback_progress',
]);

function parsePositiveMsEnv(raw: string | undefined): number {
  if (typeof raw !== 'string') return 0;
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.floor(parsed);
}

function resolveLiveMaxSessionAgeMs(turnMode: LiveTurnMode): number {
  const fallback =
    turnMode === 'auto'
      ? AUTO_LIVE_MAX_SESSION_AGE_MS
      : MANUAL_LIVE_MAX_SESSION_AGE_MS;
  const envOverride = parsePositiveMsEnv(
    turnMode === 'auto'
      ? process.env.AUTO_LIVE_MAX_SESSION_AGE_MS
      : process.env.MANUAL_LIVE_MAX_SESSION_AGE_MS
  );
  return envOverride > 0 ? envOverride : fallback;
}

// Shared gauge source across any attached live WebSocket gateways in the process.
let activeLiveSessions = 0;

function resolveLiveUpgradeHeaderStatusLine(
  statusCode: 400 | 401 | 415 | 426
): string {
  switch (statusCode) {
    case 400:
      return '400 Bad Request';
    case 401:
      return '401 Unauthorized';
    case 415:
      return '415 Unsupported Media Type';
    case 426:
      return '426 Upgrade Required';
  }
}

const KNOWN_LIVE_MODEL_ALIASES: ReadonlySet<string> = new Set([
  'fast',
  'soniox',
  'soniox-fast',
  'regular',
  'gemini-live',
  'gemini-live-native',
  'gemini-live-1',
  'gemini-live-1-full',
  'gemini-live-1-native',
  'live-1',
  'live1',
  'live1-full',
  'live-1-full',
  'gemini-live-full',
  'gemini-live-duplex-1',
  'gemini-live-duplex',
  'duplex',
  'duplex-1',
  'duplex1',
  'gemini-4-live',
  'helium',
  'neon',
  'haiku',
  'claude',
  'luna',
  'luna-fast',
  'gpt-6-luna',
  'gpt-6-luna-fast',
  'openrouter',
  'default',
  'polish',
  'soniox-gemini-polish',
  'soniox-sts-v6',
  'gemini-live-translate',
  'apple-offline',
  'offline',
]);

const KNOWN_LIVE_TTS_ALIASES: ReadonlySet<string> = new Set([
  'gemini',
  'gemini-3.8',
  'gemini3.8',
  'soniox',
  'soniox-tts',
]);

const KNOWN_LIVE_STT_ALIASES: ReadonlySet<string> = new Set([
  'soniox',
  'soniox-stt',
  'stt-rt-v6',
  'gemini',
  'gemini-stt',
  'gemini-transcribe',
  'gemini-transcribe-live-1',
]);

function isLiveSttBackendNormalized(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return (
    normalized === 'soniox-stt-rt-v6' ||
    normalized === 'gemini-transcribe-live-1' ||
    KNOWN_LIVE_STT_ALIASES.has(normalized)
  );
}

export function parseScenePreset(value: unknown): LiveScenePreset {
  if (typeof value !== 'string') return 'everyday';
  const normalized = value.trim().toLowerCase();
  return normalized === 'dining' ||
    normalized === 'travel' ||
    normalized === 'medical' ||
    normalized === 'work' ||
    normalized === 'everyday'
    ? normalized
    : 'everyday';
}

export function parsePausePacing(value: unknown): LivePausePacing {
  if (typeof value !== 'string') return 'normal';
  const normalized = value.trim().toLowerCase();
  return normalized === 'fast' ||
    normalized === 'relaxed' ||
    normalized === 'normal'
    ? normalized
    : 'normal';
}

type LiveSessionCloseOrigin =
  | 'client'
  | 'server_ping'
  | 'superseded'
  | 'idle_timeout'
  | 'server_error'
  | 'unknown';

interface ActiveClientInstanceSession {
  socket: WebSocket;
  markSuperseded: () => void;
}

interface ClientInstanceRegistry {
  sessions: Map<string, ActiveClientInstanceSession>;
  supersedeSocket: (socket: WebSocket) => void;
}

export function parseClientInstanceId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return CLIENT_INSTANCE_ID_RE.test(trimmed) ? trimmed : undefined;
}

function computePcm16Rms(pcm: Buffer): number {
  const sampleCount = pcm.length >> 1;
  if (sampleCount === 0) return 0;
  const step = sampleCount > 64 ? 4 : 1;
  let sumSq = 0;
  let counted = 0;
  for (let i = 0; i + 1 < pcm.length; i += step * 2) {
    const sample = pcm.readInt16LE(i) / 32768;
    sumSq += sample * sample;
    counted += 1;
  }
  return counted > 0 ? Math.sqrt(sumSq / counted) : 0;
}

function isNonSilentPcm16Buffer(pcm: Buffer): boolean {
  return (
    pcm.length >= 2 && computePcm16Rms(pcm) >= LIVE_RX_SILENCE_RMS_THRESHOLD
  );
}

function deriveStallCauseFromDetail(detail: string | undefined): string {
  const rawDetail = typeof detail === 'string' ? detail : '';
  const causeMatch = rawDetail.match(/cause=([a-z0-9_-]+)/i);
  if (causeMatch?.[1]) return causeMatch[1];
  if (/sttLagMs=/.test(rawDetail)) return 'proc_lag_stall';
  return 'deaf_asr_no_accepted_tokens';
}

function sanitizeLogToken(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'unknown'
  );
}

interface ParsedLiveParams {
  liveModel: LiveModelId;
  liveTts: LiveTtsBackend;
  liveStt: LiveSttBackend;
  direction: LiveDirection;
  partnerLang: PartnerLanguage;
  turnMode: 'manual' | 'auto';
  tone: ToneRegister;
  inputSampleRate: 8000 | 16000;
  scenePreset: LiveScenePreset;
  sessionGlossary: string;
  pausePacing: LivePausePacing;
  ambientNoisy: boolean;
  simultaneousSpeech: boolean;
  outputIsolated: boolean;
  enSpeakerGender: SpeakerGender;
  thSpeakerGender: SpeakerGender;
  enSpeakerName: string;
  thSpeakerName: string;
  enVoiceId?: string;
  thVoiceId?: string;
  recentContext: ContextMessage[];
  speakerMemory: SpeakerMemory;
  partnerProfile?: PartnerProfile;
  gatheringMode: boolean;
  gatheringAutoClone: boolean;
  voiceAutoMatch: boolean;
  textOnly: boolean;
  awaitInit: boolean;
  binaryAudio: boolean;
  binaryTts: boolean;
  clientInstanceId?: string;
  devConfig?: Partial<ServerDevConfig>;
}

function isClientDevConfigEnabled(): boolean {
  return process.env.DISABLE_CLIENT_DEV_CONFIG !== '1';
}

/**
 * Server-side global kill switch for negotiated KPA1 binary audio framing.
 * Defaults enabled; set WS_BINARY_AUDIO=0|false|off|no to force v1 JSON audio.
 */
export function isWsBinaryAudioEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const raw = env.WS_BINARY_AUDIO?.trim().toLowerCase();
  if (!raw) return true;
  return raw !== '0' && raw !== 'false' && raw !== 'off' && raw !== 'no';
}

export interface AttachLiveTranslateOptions {
  getSonioxApiKey?: () => string | undefined;
  getGeminiApiKey?: () => string | undefined;
  getAnthropicApiKey?: () => string | undefined;
  getOpenRouterApiKey?: () => string | undefined;
  connectUnified?: typeof connectUnifiedLiveBridge;
  /** Optional auth verifier for WebSocket upgrades (returns false -> HTTP 401). */
  verifyAuth?: (req: http.IncomingMessage) => boolean;
  /** When true, ignore upgrades for paths other than `/ws/live-translate` instead of returning 404. */
  skipUnhandledUpgrade?: boolean;
  /** Optional overrides for deterministic unit testing. */
  maxClientAudioBufferedBytes?: number;
  clientAudioDropHealthThrottleMs?: number;
}

interface ProviderKeyReaders {
  readSonioxKey: () => string | undefined;
  readGeminiKey: () => string | undefined;
  readAnthropicKey: () => string | undefined;
  readOpenRouterKey: () => string | undefined;
}

function validateEngineProviderKeys(
  params: ParsedLiveParams,
  readers: ProviderKeyReaders
):
  | {
      ok: true;
      sonioxKey: string;
      geminiKey?: string;
      effectiveLiveModel: LiveModelId;
      effectiveLiveTts: LiveTtsBackend;
      effectiveLiveStt?: LiveSttBackend;
    }
  | { ok: false; errorMessage: string; closeReason: string } {
  const sonioxKeyRaw = readers.readSonioxKey();
  const sonioxAvailable = isSonioxLiveEnabled(sonioxKeyRaw);
  const geminiRaw = readers.readGeminiKey();
  const geminiAvailable = isGeminiConfigured(geminiRaw);
  const anthropicAvailable = isAnthropicConfigured(readers.readAnthropicKey());
  const openrouterAvailable = isOpenRouterConfigured(
    readers.readOpenRouterKey()
  );

  let effectiveLiveModel: LiveModelId = params.liveModel;
  let spec = getLiveModelSpec(effectiveLiveModel);
  if (spec.pipeline === 'apple-offline') {
    return {
      ok: false,
      errorMessage:
        'Apple Offline translation runs entirely on-device. Choose it offline in the app instead of opening a live WebSocket.',
      closeReason: 'apple_offline is device-only',
    };
  }
  if (spec.pipeline === 'gemini-live-translate') {
    if (!geminiAvailable) {
      return {
        ok: false,
        errorMessage:
          'Gemini Live Translate is not configured on this server (missing GEMINI_API_KEY).',
        closeReason: 'GEMINI_API_KEY not configured',
      };
    }
    return {
      ok: true,
      sonioxKey: sonioxAvailable ? sonioxKeyRaw!.trim() : '',
      geminiKey: geminiRaw!.trim(),
      effectiveLiveModel,
      effectiveLiveTts: params.liveTts,
    };
  }

  if (params.gatheringMode && !spec.supportsGathering) {
    effectiveLiveModel = geminiAvailable
      ? 'gemini-4-helium'
      : anthropicAvailable
      ? 'claude-haiku-5-5'
      : openrouterAvailable
      ? 'gpt-6-luna-fast'
      : 'gemini-4-helium';
    spec = getLiveModelSpec(effectiveLiveModel);
  }

  if (spec.pipeline === 'gemini-live-native-full') {
    if (!geminiAvailable) {
      return {
        ok: false,
        errorMessage:
          'Gemini Live 1 Full is not configured on this server (missing GEMINI_API_KEY).',
        closeReason: 'GEMINI_API_KEY not configured',
      };
    }
    return {
      ok: true,
      sonioxKey: sonioxAvailable ? sonioxKeyRaw!.trim() : '',
      geminiKey: geminiRaw!.trim(),
      effectiveLiveModel,
      effectiveLiveTts: params.liveTts,
    };
  }

  if (spec.pipeline === 'gemini-live-duplex') {
    if (process.env.DISABLE_GEMINI_LIVE_DUPLEX === '1') {
      return {
        ok: false,
        errorMessage:
          'Gemini Live Duplex 1 is disabled on this server. Choose another translator.',
        closeReason: 'Gemini Live Duplex disabled',
      };
    }
    if (!geminiAvailable) {
      return {
        ok: false,
        errorMessage:
          'Gemini Live Duplex 1 is not configured on this server (missing GEMINI_API_KEY).',
        closeReason: 'GEMINI_API_KEY not configured',
      };
    }
    if (params.turnMode === 'manual') {
      return {
        ok: false,
        errorMessage:
          'Gemini Live Duplex 1 is full-duplex and only supports Auto mode. Choose Auto or another translator.',
        closeReason: 'duplex requires auto mode',
      };
    }
    return {
      ok: true,
      sonioxKey: sonioxAvailable ? sonioxKeyRaw!.trim() : '',
      geminiKey: geminiRaw!.trim(),
      effectiveLiveModel,
      effectiveLiveTts: params.liveTts,
    };
  }

  let effectiveLiveStt: LiveSttBackend;
  if (spec.supportsSttSelection) {
    const isSttAvailable = (id: LiveSttBackend): boolean => {
      const provider = getLiveSttSpec(id).provider;
      return provider === 'gemini' ? geminiAvailable : sonioxAvailable;
    };
    const requestedStt = parseLiveStt(params.liveStt ?? DEFAULT_LIVE_STT);
    if (params.gatheringMode) {
      // Gathering Mode relies on Soniox speaker diarization.
      effectiveLiveStt = 'soniox-stt-rt-v6';
    } else if (isSttAvailable(requestedStt)) {
      effectiveLiveStt = requestedStt;
    } else if (isSttAvailable(DEFAULT_LIVE_STT)) {
      effectiveLiveStt = DEFAULT_LIVE_STT;
    } else if (isSttAvailable('gemini-transcribe-live-1')) {
      effectiveLiveStt = 'gemini-transcribe-live-1';
    } else {
      effectiveLiveStt = requestedStt;
    }

    const sttProvider = getLiveSttSpec(effectiveLiveStt).provider;
    if (sttProvider === 'soniox' && !sonioxAvailable) {
      return {
        ok: false,
        errorMessage: params.gatheringMode
          ? 'Gathering Mode requires Soniox speech recognition, but this server is missing SONIOX_API_KEY.'
          : 'Live voice translation is not configured on this server (missing SONIOX_API_KEY).',
        closeReason: 'SONIOX_API_KEY not configured',
      };
    }
    if (sttProvider === 'gemini' && !geminiAvailable) {
      return {
        ok: false,
        errorMessage:
          'Speech recognition is not configured on this server (missing GEMINI_API_KEY).',
        closeReason: 'GEMINI_API_KEY not configured',
      };
    }
  } else {
    effectiveLiveStt = 'soniox-stt-rt-v6';
    if (!sonioxAvailable) {
      return {
        ok: false,
        errorMessage:
          'Live voice translation is not configured on this server (missing SONIOX_API_KEY).',
        closeReason: 'SONIOX_API_KEY not configured',
      };
    }
  }

  for (const requiredProvider of spec.requiredProviders) {
    if (requiredProvider === 'gemini' && !geminiAvailable) {
      return {
        ok: false,
        errorMessage:
          'Translation service is not configured on this server (missing GEMINI_API_KEY).',
        closeReason: 'GEMINI_API_KEY not configured',
      };
    }
    if (requiredProvider === 'anthropic' && !anthropicAvailable) {
      return {
        ok: false,
        errorMessage:
          'Translation service is not configured on this server (missing ANTHROPIC_API_KEY).',
        closeReason: 'ANTHROPIC_API_KEY not configured',
      };
    }
    if (requiredProvider === 'openrouter' && !openrouterAvailable) {
      return {
        ok: false,
        errorMessage:
          'Translation service is not configured on this server (missing OPENROUTER_API_KEY).',
        closeReason: 'OPENROUTER_API_KEY not configured',
      };
    }
  }

  let effectiveLiveTts: LiveTtsBackend = params.liveTts;
  if (spec.supportsTtsSelection) {
    const isTtsAvailable = (id: LiveTtsBackend): boolean => {
      if (id === 'gemini-3.8-tts') return geminiAvailable;
      return sonioxAvailable;
    };
    const requested = parseLiveTts(params.liveTts);
    if (isTtsAvailable(requested)) {
      effectiveLiveTts = requested;
    } else if (isTtsAvailable(DEFAULT_LIVE_TTS)) {
      effectiveLiveTts = DEFAULT_LIVE_TTS;
    } else if (isTtsAvailable('gemini-3.8-tts')) {
      effectiveLiveTts = 'gemini-3.8-tts';
    } else {
      return {
        ok: false,
        errorMessage:
          'Voice output is not configured on this server (missing SONIOX_API_KEY and GEMINI_API_KEY).',
        closeReason: 'no TTS provider configured',
      };
    }
  }

  return {
    ok: true,
    sonioxKey: sonioxAvailable ? sonioxKeyRaw!.trim() : '',
    ...(geminiAvailable ? { geminiKey: geminiRaw!.trim() } : {}),
    effectiveLiveModel,
    effectiveLiveTts,
    effectiveLiveStt,
  };
}

function safeParseRequestUrl(req: http.IncomingMessage): URL {
  const host = req.headers.host || 'localhost';
  try {
    return new URL(req.url ?? '/', `http://${host}`);
  } catch {
    return new URL('/', 'http://localhost');
  }
}

function parseLiveRoutingParams(url: URL): {
  direction: LiveDirection;
  partnerLang: PartnerLanguage;
  turnMode: 'manual' | 'auto';
  tone: ToneRegister;
} {
  const directionParam = url.searchParams.get('direction');
  const direction: LiveDirection =
    directionParam === 'en-to-th' ||
    directionParam === 'th-to-en' ||
    directionParam === 'et-to-th' ||
    directionParam === 'th-to-et'
      ? directionParam
      : 'auto';

  const partnerLangParam = url.searchParams.get('partnerLang');
  const partnerLang: PartnerLanguage =
    partnerLangParam === 'et' ||
    direction === 'et-to-th' ||
    direction === 'th-to-et'
      ? 'et'
      : 'en';

  const turnMode =
    url.searchParams.get('turnMode') === 'manual' ? 'manual' : 'auto';
  const toneParam = url.searchParams.get('tone');
  const tone: ToneRegister =
    toneParam === 'casual' || toneParam === 'polite' ? toneParam : 'couple';

  return { direction, partnerLang, turnMode, tone };
}

function parseLiveProviderParams(url: URL): {
  liveModel: LiveModelId;
  liveTts: LiveTtsBackend;
  liveStt: LiveSttBackend;
} {
  // Canonical native-app query params only; dead PWA aliases (engine/model/
  // proModel/tts/proTts/stt) are intentionally ignored.
  const rawModel = (url.searchParams.get('liveModel') ?? '').trim();
  const rawTts = (url.searchParams.get('liveTts') ?? '').trim();
  const rawStt = (url.searchParams.get('liveStt') ?? '').trim();

  let liveModel: LiveModelId;
  if (rawModel) {
    const normalizedModel = rawModel.toLowerCase();
    liveModel = parseLiveModel(rawModel);
    if (
      !isLiveModelId(normalizedModel) &&
      !KNOWN_LIVE_MODEL_ALIASES.has(normalizedModel)
    ) {
      console.warn(
        `[LiveBridge] Unknown liveModel "${rawModel.slice(0, LIVE_PARAM_WARNING_TRUNCATE_CHARS)}"; falling back to ${DEFAULT_LIVE_MODEL}.`
      );
    }
  } else {
    // Default to the zero-drift Soniox + optional schema-locked register polish spine.
    liveModel = DEFAULT_LIVE_MODEL;
  }
  const liveTts = parseLiveTts(rawTts || undefined);

  const normalizedTts = rawTts.toLowerCase();
  if (
    rawTts &&
    !isLiveTtsBackend(normalizedTts) &&
    !KNOWN_LIVE_TTS_ALIASES.has(normalizedTts)
  ) {
    console.warn(
      `[LiveBridge] Unknown liveTts "${rawTts.slice(0, LIVE_PARAM_WARNING_TRUNCATE_CHARS)}"; falling back to ${DEFAULT_LIVE_TTS}.`
    );
  }

  const liveStt = parseLiveStt(rawStt || undefined);
  if (
    rawStt &&
    !isLiveSttBackendNormalized(rawStt)
  ) {
    console.warn(
      `[LiveBridge] Unknown liveStt "${rawStt.slice(0, LIVE_PARAM_WARNING_TRUNCATE_CHARS)}"; falling back to ${DEFAULT_LIVE_STT}.`
    );
  }

  return { liveModel, liveTts, liveStt };
}

function parseLiveQueryFields(url: URL) {
  const parseGender = (raw: string | null): SpeakerGender =>
    raw === 'male' || raw === 'female' ? raw : 'neutral';

  const inputSampleRate: 8000 | 16000 =
    (url.searchParams.get('inputSampleRate') ?? '').trim() === '8000'
      ? 8000
      : 16000;
  const scenePreset: LiveScenePreset = parseScenePreset(
    url.searchParams.get('scene')
  );
  const pausePacing: LivePausePacing = parsePausePacing(
    url.searchParams.get('pausePacing')
  );
  const enVoiceId = sanitizeClonedVoiceId(
    url.searchParams.get('enVoiceId')
  );
  const thVoiceId = sanitizeClonedVoiceId(
    url.searchParams.get('thVoiceId')
  );
  const clientInstanceId = parseClientInstanceId(
    url.searchParams.get('clientInstanceId')
  );

  return {
    inputSampleRate,
    scenePreset,
    sessionGlossary: '',
    pausePacing,
    ambientNoisy: url.searchParams.get('ambientNoisy') === '1',
    simultaneousSpeech: url.searchParams.get('simultaneous') === '1',
    outputIsolated: false,
    enSpeakerGender: parseGender(url.searchParams.get('enGender')),
    thSpeakerGender: parseGender(url.searchParams.get('thGender')),
    enSpeakerName: (url.searchParams.get('enName') ?? '').trim().slice(0, 24),
    thSpeakerName: (url.searchParams.get('thName') ?? '').trim().slice(0, 24),
    ...(enVoiceId ? { enVoiceId } : {}),
    ...(thVoiceId ? { thVoiceId } : {}),
    recentContext: [] as ContextMessage[],
    speakerMemory: parseSpeakerMemoryFromQuery(
      url.searchParams.get('mem') ?? ''
    ),
    gatheringMode: url.searchParams.get('gathering') === '1',
    // Voice cloning requires explicit client opt-in (`autoClone=1`); never default-on.
    gatheringAutoClone: url.searchParams.get('autoClone') === '1',
    // Preset voice auto-match requires explicit client opt-in (`voiceMatch=1`).
    voiceAutoMatch: url.searchParams.get('voiceMatch') === '1',
    textOnly: url.searchParams.get('textOnly') === '1',
    awaitInit: url.searchParams.get('awaitInit') === '1',
    binaryAudio:
      isWsBinaryAudioEnabled() && url.searchParams.get('binaryAudio') === '1',
    binaryTts:
      isWsBinaryAudioEnabled() && url.searchParams.get('binaryTts') === '1',
    ...(clientInstanceId ? { clientInstanceId } : {}),
  };
}

function parseLiveSessionParams(req: http.IncomingMessage): ParsedLiveParams {
  const url = safeParseRequestUrl(req);
  const { direction, partnerLang, turnMode, tone } =
    parseLiveRoutingParams(url);
  const { liveModel, liveTts, liveStt } = parseLiveProviderParams(url);
  const queryFields = parseLiveQueryFields(url);
  return {
    liveModel,
    liveTts,
    liveStt,
    direction,
    partnerLang,
    turnMode,
    tone,
    ...queryFields,
  };
}

interface MappedBridgeError {
  message: string;
  fatal: boolean;
}

function mapOpenRouterBridgeError(raw: string): MappedBridgeError | null {
  if (/OPENROUTER_API_KEY/i.test(raw)) {
    return {
      message:
        /(?:authentication_error|permission_error|\b401\b|\b403\b|rejected|unauthorized|invalid.*(?:api.?key|bearer|token|credentials)|user not found)/i.test(
          raw
        )
          ? 'OpenRouter API access was rejected. Please verify OPENROUTER_API_KEY in Settings > Secrets.'
          : 'Translation service is not configured on this server (missing OPENROUTER_API_KEY).',
      fatal: true,
    };
  }
  if (
    /OpenRouter.*(?:credit balance|insufficient.?credits|spend limit|\b402\b)|insufficient.?credits/i.test(
      raw
    )
  ) {
    return {
      message:
        'OpenRouter API credit balance or spend limit reached. Please check your OpenRouter billing settings.',
      fatal: true,
    };
  }
  if (
    !/invalid_request_error/i.test(raw) &&
    /OpenRouter.*(?:authentication|permission|\b401\b|\b403\b|rejected|unauthorized|invalid.*(?:api.?key|bearer|token|credentials)|user not found)|OpenRouter API \((?:401|403)\b/i.test(
      raw
    )
  ) {
    return {
      message:
        'OpenRouter API access was rejected. Please verify OPENROUTER_API_KEY in Settings > Secrets.',
      fatal: true,
    };
  }
  return null;
}

function mapAnthropicBridgeError(raw: string): MappedBridgeError | null {
  if (/ANTHROPIC_API_KEY/i.test(raw)) {
    return {
      message:
        /authentication_error|permission_error|\b401\b|\b403\b|rejected|unauthorized|invalid.*(?:api.?key|x-api-key|bearer|token|credentials)/i.test(
          raw
        )
          ? 'Anthropic API access was rejected. Please verify ANTHROPIC_API_KEY in Settings > Secrets.'
          : 'Translation service is not configured on this server (missing ANTHROPIC_API_KEY).',
      fatal: true,
    };
  }
  if (
    /Anthropic.*(?:credit balance|spend limit)|credit balance|spend limit/i.test(
      raw
    )
  ) {
    return {
      message:
        'Anthropic API credit balance or spend limit reached. Please check your Anthropic billing settings.',
      fatal: true,
    };
  }
  if (
    !/invalid_request_error/i.test(raw) &&
    /Anthropic.*(?:authentication_error|permission_error|\b401\b|\b403\b|rejected|unauthorized|invalid.*(?:api.?key|x-api-key|bearer|token|credentials))|authentication_error|permission_error|invalid.*(?:x-api-key|bearer)/i.test(
      raw
    )
  ) {
    return {
      message:
        'Anthropic API access was rejected. Please verify ANTHROPIC_API_KEY in Settings > Secrets.',
      fatal: true,
    };
  }
  return null;
}

function mapGeminiBridgeError(raw: string): MappedBridgeError | null {
  if (/GEMINI_API_KEY/i.test(raw)) {
    return {
      message:
        /API_KEY_INVALID|PERMISSION_DENIED|\b401\b|\b403\b|rejected|unauthorized|invalid/i.test(
          raw
        )
          ? 'Gemini API access was rejected. Please verify GEMINI_API_KEY in Settings > Secrets.'
          : 'Translation service is not configured on this server (missing GEMINI_API_KEY).',
      fatal: true,
    };
  }
  if (
    /Gemini.*(?:API_KEY_INVALID|PERMISSION_DENIED|\b401\b|\b403\b|rejected|unauthorized)/i.test(
      raw
    )
  ) {
    return {
      message:
        'Gemini API access was rejected. Please verify GEMINI_API_KEY in Settings > Secrets.',
      fatal: true,
    };
  }
  return null;
}

function mapGenericRateTimeoutError(raw: string): MappedBridgeError | null {
  if (/429|rate limit|rate_limit_error|quota/i.test(raw)) {
    return {
      message:
        'Live voice rate limit reached. Please wait a moment and try again.',
      fatal: false,
    };
  }
  if (
    /\b529\b|overloaded|overloaded_error|high demand|momentarily busy/i.test(
      raw
    )
  ) {
    return {
      message:
        'Translation model is momentarily busy. Please wait a moment and try again.',
      fatal: false,
    };
  }
  if (/timeout|timed out/i.test(raw)) {
    return {
      message: 'Live voice connection timed out. Please try again.',
      fatal: false,
    };
  }
  return null;
}

function mapSonioxBridgeError(err: unknown): MappedBridgeError {
  const raw = err instanceof Error ? err.message : String(err);
  if (/SONIOX_API_KEY/i.test(raw)) {
    return {
      message:
        'Live voice translation is not configured on this server (missing SONIOX_API_KEY).',
      fatal: true,
    };
  }
  const openRouterResult = mapOpenRouterBridgeError(raw);
  if (openRouterResult) return openRouterResult;
  const anthropicResult = mapAnthropicBridgeError(raw);
  if (anthropicResult) return anthropicResult;
  const geminiResult = mapGeminiBridgeError(raw);
  if (geminiResult) return geminiResult;
  if (
    /API_KEY_INVALID|PERMISSION_DENIED|\b401\b|\b403\b|unauthorized|invalid api key|API access was rejected/i.test(
      raw
    )
  ) {
    return {
      message:
        'Soniox API access was rejected. Please verify SONIOX_API_KEY in Settings > Secrets.',
      fatal: true,
    };
  }
  if (/not configured on this server/i.test(raw)) {
    return {
      message: raw,
      fatal: true,
    };
  }
  const rateTimeoutResult = mapGenericRateTimeoutError(raw);
  if (rateTimeoutResult) return rateTimeoutResult;
  return {
    message: 'Could not connect to live voice service. Please try again.',
    fatal: false,
  };
}

/**
 * Attaches the `/ws/live-translate` WebSocket gateway backed by the single
 * unified live bridge (`soniox-direct`, `gemini-live-1`, `gemini-live-duplex-1`,
 * `gemini-4-helium`, `gemini-4-neon`, `claude-haiku-5-5`,
 * `gpt-6-luna-fast`).
 */
export function attachLiveTranslateWebSocket(
  server: http.Server,
  options?: AttachLiveTranslateOptions
): () => void {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: WS_MAX_PAYLOAD_BYTES,
  });
  const wsConnectionGuard = new WebSocketConnectionGuard({
    maxTotalConnections: MAX_CONCURRENT_LIVE_SESSIONS,
    maxConnectionsPerIp: MAX_CONCURRENT_LIVE_SESSIONS_PER_IP,
    upgradeRateLimitPerIp: LIVE_UPGRADE_RATE_LIMIT_PER_IP,
    upgradeRateWindowMs: LIVE_UPGRADE_RATE_WINDOW_MS,
  });
  const activeClientInstanceSessions = new Map<
    string,
    ActiveClientInstanceSession
  >();
  const supersedeSocket = (previousSocket: WebSocket): void => {
    try {
      if (previousSocket.readyState === WebSocket.OPEN) {
        previousSocket.close(1000, 'superseded_by_reconnect');
      } else if (previousSocket.readyState !== WebSocket.CLOSED) {
        previousSocket.terminate();
      }
    } catch {
      try {
        previousSocket.terminate();
      } catch {
        // Ignore close/terminate race
      }
    }
    if (previousSocket.readyState !== WebSocket.CLOSED) {
      const fallbackTimer = setTimeout(() => {
        try {
          if (previousSocket.readyState !== WebSocket.CLOSED) {
            previousSocket.terminate();
          }
        } catch {
          // Ignore terminate race
        }
      }, SUPERSEDED_SOCKET_TERMINATE_GRACE_MS);
      fallbackTimer.unref?.();
      previousSocket.once('close', () => clearTimeout(fallbackTimer));
    }
  };
  const clientInstanceRegistry: ClientInstanceRegistry = {
    sessions: activeClientInstanceSessions,
    supersedeSocket,
  };
  const isProduction = isServerProduction();
  const readSonioxKey =
    options?.getSonioxApiKey ?? (() => process.env.SONIOX_API_KEY);
  const readGeminiKey =
    options?.getGeminiApiKey ?? (() => process.env.GEMINI_API_KEY);
  const readAnthropicKey =
    options?.getAnthropicApiKey ?? (() => process.env.ANTHROPIC_API_KEY);
  const readOpenRouterKey =
    options?.getOpenRouterApiKey ?? (() => process.env.OPENROUTER_API_KEY);

  server.on('upgrade', (request, socket, head) => {
    const rejectUpgrade = (statusLine: string) => {
      try {
        socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
      } catch {
        // Socket may already be destroyed
      }
    };

    const url = safeParseRequestUrl(request);
    if (url.pathname !== '/ws/live-translate') {
      if (!options?.skipUnhandledUpgrade) {
        rejectUpgrade('404 Not Found');
      }
      return;
    }
    if (socket.destroyed) return;

    const headerValidation = validateLiveWsUpgradeHeaders(request.headers);
    if (!headerValidation.ok) {
      rejectUpgrade(
        resolveLiveUpgradeHeaderStatusLine(headerValidation.statusCode)
      );
      return;
    }

    if (options?.verifyAuth && !options.verifyAuth(request)) {
      rejectUpgrade('401 Unauthorized');
      return;
    }

    // Native iOS URLSessionWebSocketTask clients do not send an Origin header.
    // Upgrade authentication (Bearer/walkie verifyAuth) is enforced above, so
    // missing Origin is allowed while any present browser Origin is still
    // strictly validated against host/allowlist in production.
    const originValidation = validateLiveWsUpgradeOrigin({
      originHeader: request.headers.origin,
      hostHeader: request.headers.host,
      allowedOriginsEnv: process.env.ALLOWED_WS_ORIGINS,
      isProduction,
      allowMissingOrigin: true,
    });
    if (!originValidation.allowed) {
      rejectUpgrade('403 Forbidden');
      return;
    }

    const clientIp = getTrustedClientIpFromRequest(request);
    const acquired = wsConnectionGuard.acquire(clientIp);
    if (!acquired.allowed) {
      if (acquired.reason === 'global_connection_limit') {
        rejectUpgrade('503 Service Unavailable');
      } else {
        rejectUpgrade('429 Too Many Requests');
      }
      return;
    }
    const releaseSlot = acquired.release;
    socket.once('close', releaseSlot);
    socket.once('error', releaseSlot);

    wss.handleUpgrade(request, socket, head, (ws) => {
      ws.once('close', releaseSlot);
      ws.once('error', releaseSlot);
      wss.emit('connection', ws, request);
    });
  });

  wss.on('connection', (clientWs: WebSocket, req: http.IncomingMessage) => {
    activeLiveSessions += 1;
    defaultMetricsRegistry.setWsActiveSessions(activeLiveSessions);
    let sessionMetricReleased = false;
    const releaseSessionMetric = () => {
      if (sessionMetricReleased) return;
      sessionMetricReleased = true;
      activeLiveSessions = Math.max(0, activeLiveSessions - 1);
      defaultMetricsRegistry.setWsActiveSessions(activeLiveSessions);
    };
    clientWs.once('close', releaseSessionMetric);
    clientWs.once('error', releaseSessionMetric);

    void handleClientConnection(
      clientWs,
      req,
      { readSonioxKey, readGeminiKey, readAnthropicKey, readOpenRouterKey },
      options?.connectUnified ?? connectUnifiedLiveBridge,
      {
        maxClientAudioBufferedBytes:
          options?.maxClientAudioBufferedBytes ??
          MAX_CLIENT_WS_AUDIO_BUFFERED_BYTES,
        clientAudioDropHealthThrottleMs:
          options?.clientAudioDropHealthThrottleMs ??
          CLIENT_AUDIO_DROP_HEALTH_THROTTLE_MS,
      },
      clientInstanceRegistry
    );
  });

  return () => {
    activeClientInstanceSessions.clear();
    for (const client of wss.clients) {
      try {
        if (client.readyState === WebSocket.OPEN) {
          client.close(WS_CLOSE_GOING_AWAY, 'Server restarting');
        } else {
          client.terminate();
        }
      } catch {
        // Ignore shutdown close races
      }
    }
    try {
      wss.close();
    } catch {
      // Ignore wss close race
    }
  };
}

async function handleClientConnection(
  clientWs: WebSocket,
  req: http.IncomingMessage,
  keyReaders: ProviderKeyReaders,
  connectUnified: typeof connectUnifiedLiveBridge,
  backpressureConfig: {
    maxClientAudioBufferedBytes: number;
    clientAudioDropHealthThrottleMs: number;
  },
  clientInstanceRegistry: ClientInstanceRegistry
): Promise<void> {
  const params = parseLiveSessionParams(req);
  const { direction, turnMode, tone } = params;
  const protocolGuard = new LiveSessionProtocolGuard(turnMode);
  const usageSid = randomBytes(4).toString('hex');
  const connectionStartedAt = Date.now();
  let usageSessionEnded = false;
  let sessionCloseCode: number | undefined;
  let closeOrigin: LiveSessionCloseOrigin = 'unknown';
  let rxAudioFrames = 0;
  let rxNonSilentFrames = 0;
  let rxAudioBytes = 0;
  const actionableLogLastAt = new Map<string, number>();
  const emitActionableLog = (key: string, message: string): void => {
    const now = Date.now();
    const last = actionableLogLastAt.get(key);
    if (last !== undefined && now - last < LIVE_ACTIONABLE_LOG_RATE_LIMIT_MS) {
      return;
    }
    actionableLogLastAt.delete(key);
    actionableLogLastAt.set(key, now);
    while (actionableLogLastAt.size > 32) {
      const oldest = actionableLogLastAt.keys().next().value;
      if (oldest === undefined) break;
      actionableLogLastAt.delete(oldest);
    }
    console.info(message);
  };
  const clientInstanceId = params.clientInstanceId;
  const authHeaderRaw =
    typeof req.headers.authorization === 'string'
      ? req.headers.authorization.trim()
      : '';
  const clientInstanceScope = authHeaderRaw
    ? createHash('sha256').update(authHeaderRaw).digest('hex').slice(0, 16)
    : 'default';
  const clientInstanceKey = clientInstanceId
    ? `${clientInstanceScope}:${clientInstanceId}`
    : undefined;
  let clientInstanceRegistered = false;
  const registerClientInstanceTakeover = () => {
    if (!clientInstanceKey || clientInstanceRegistered) return;
    clientInstanceRegistered = true;
    const previous = clientInstanceRegistry.sessions.get(clientInstanceKey);
    if (previous && previous.socket !== clientWs) {
      previous.markSuperseded();
      clientInstanceRegistry.supersedeSocket(previous.socket);
    }
    const entry: ActiveClientInstanceSession = {
      socket: clientWs,
      markSuperseded: () => {
        closeOrigin = 'superseded';
      },
    };
    clientInstanceRegistry.sessions.set(clientInstanceKey, entry);
    const cleanupClientInstanceEntry = () => {
      const current = clientInstanceRegistry.sessions.get(clientInstanceKey);
      if (current === entry) {
        clientInstanceRegistry.sessions.delete(clientInstanceKey);
      }
    };
    clientWs.once('close', cleanupClientInstanceEntry);
    clientWs.once('error', cleanupClientInstanceEntry);
  };
  let lastBridgeUsageStats: UsageSessionStats | null = null;
  const localUsageStats: UsageSessionStats & {
    clientAudioDropChunks: number;
  } = {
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
    clientAudioDropChunks: 0,
  };

  let clientClosed = false;
  let closingDown = false;
  let readySent = false;
  let sessionInitReceived = false;
  let bridgeConnectStarted = false;
  let pendingLateSessionInit: ReturnType<typeof sanitizeSessionInitFrame> | null =
    null;
  let resolveSessionInit: (() => void) | null = null;
  let activeBridge: SonioxLiveBridgeController | null = null;
  let activeLiveModel: LiveModelId = params.liveModel;
  type TurnMetricState = {
    firstInputAt: number;
    firstOutputAt?: number;
    sourceLang?: LanguageCode;
    targetLang?: LanguageCode;
  };
  const turnMetricsById = new Map<number, TurnMetricState>();
  const pruneTurnMetrics = () => {
    while (turnMetricsById.size > MAX_TRACKED_TURN_METRICS) {
      const oldest = turnMetricsById.keys().next().value;
      if (oldest === undefined) break;
      turnMetricsById.delete(oldest);
    }
  };
  const resolveDefaultMetricLangs = (): {
    sourceLang?: LanguageCode;
    targetLang?: LanguageCode;
  } => {
    switch (direction) {
      case 'en-to-th':
        return { sourceLang: 'en', targetLang: 'th' };
      case 'th-to-en':
        return { sourceLang: 'th', targetLang: 'en' };
      case 'et-to-th':
        return { sourceLang: 'et', targetLang: 'th' };
      case 'th-to-et':
        return { sourceLang: 'th', targetLang: 'et' };
      case 'auto':
        return {};
    }
  };
  const recordTurnMetricInput = (
    turnId: number,
    meta?: LiveInputTranscriptMeta
  ) => {
    const defaults = resolveDefaultMetricLangs();
    const existing = turnMetricsById.get(turnId);
    if (!existing) {
      turnMetricsById.set(turnId, {
        firstInputAt: Date.now(),
        sourceLang: meta?.sourceLang ?? defaults.sourceLang,
        targetLang: meta?.targetLang ?? defaults.targetLang,
      });
      pruneTurnMetrics();
      return;
    }
    if (!existing.sourceLang && (meta?.sourceLang ?? defaults.sourceLang)) {
      existing.sourceLang = meta?.sourceLang ?? defaults.sourceLang;
    }
    if (!existing.targetLang && (meta?.targetLang ?? defaults.targetLang)) {
      existing.targetLang = meta?.targetLang ?? defaults.targetLang;
    }
  };
  const recordTurnMetricOutput = (
    turnId: number,
    langs?: { sourceLang?: LanguageCode; targetLang?: LanguageCode }
  ) => {
    const entry = turnMetricsById.get(turnId);
    if (!entry) return;
    if (!entry.sourceLang && langs?.sourceLang) {
      entry.sourceLang = langs.sourceLang;
    }
    if (!entry.targetLang && langs?.targetLang) {
      entry.targetLang = langs.targetLang;
    }
    if (entry.firstOutputAt !== undefined) return;
    entry.firstOutputAt = Date.now();
    defaultMetricsRegistry.observeLiveTtft({
      provider: getLiveModelSpec(activeLiveModel).provider,
      languagePair: metricsLanguagePair(entry.sourceLang, entry.targetLang),
      ttftMs: Math.max(0, entry.firstOutputAt - entry.firstInputAt),
    });
  };
  const recordTurnMetricComplete = (turnId: number, empty?: boolean) => {
    const entry = turnMetricsById.get(turnId);
    if (!entry) return;
    turnMetricsById.delete(turnId);
    if (empty) return;
    defaultMetricsRegistry.observeTurnTranslationDuration({
      provider: getLiveModelSpec(activeLiveModel).provider,
      languagePair: metricsLanguagePair(entry.sourceLang, entry.targetLang),
      durationMs: Math.max(0, Date.now() - entry.firstInputAt),
    });
  };
  const pendingGatheringSpeakerUpdates = new Map<
    string,
    SanitizedGatheringSpeakerUpdate
  >();
  let pendingPreReadyDevConfigUpdate: Partial<ServerDevConfig> | null = null;
  const pendingPreReadyControlFrames: ClientLiveFrame[] = [];

  const sessionStartedAt = Date.now();
  let lastActivityAt = sessionStartedAt;
  const markActivity = () => {
    lastActivityAt = Date.now();
  };

  let droppedClientAudioChunks = 0;
  let lastClientAudioDropHealthAt = 0;
  let lastBinaryFrameRejectLogAt = 0;
  let lastBinaryRateLimitHealthAt = Number.NEGATIVE_INFINITY;
  const logBinaryFrameRejected = (reason: string) => {
    const now = Date.now();
    if (now - lastBinaryFrameRejectLogAt < BINARY_AUDIO_REJECT_LOG_THROTTLE_MS) {
      return;
    }
    lastBinaryFrameRejectLogAt = now;
    console.warn(
      `[LiveBridge] Dropped binary audio frame (${reason}).`
    );
  };

  const dropDownstreamAudioForBackpressure = (): false => {
    droppedClientAudioChunks += 1;
    localUsageStats.clientAudioDropChunks = droppedClientAudioChunks;
    const now = Date.now();
    if (
      lastClientAudioDropHealthAt === 0 ||
      now - lastClientAudioDropHealthAt >=
        backpressureConfig.clientAudioDropHealthThrottleMs
    ) {
      lastClientAudioDropHealthAt = now;
      console.warn(
        `[LiveBridge] Dropping downstream audio chunk due to client WS backpressure (bufferedAmount=${clientWs.bufferedAmount}, limit=${backpressureConfig.maxClientAudioBufferedBytes}, dropped=${droppedClientAudioChunks}).`
      );
      safeWsSend(
        clientWs,
        JSON.stringify({
          type: 'health',
          code: 'queue_busy',
          severity: 'warn',
          message: 'Slow connection — skipped queued audio to stay live.',
          detail: `clientWsBufferedBytes=${clientWs.bufferedAmount} dropped=${droppedClientAudioChunks}`,
        })
      );
    }
    return false;
  };

  const sendJson = (payload: Record<string, unknown>): boolean => {
    if (
      payload.type === 'audio' &&
      clientWs.bufferedAmount > backpressureConfig.maxClientAudioBufferedBytes
    ) {
      return dropDownstreamAudioForBackpressure();
    }
    return safeWsSend(clientWs, JSON.stringify(payload));
  };

  const sendBinaryFrame = (frame: Buffer): boolean => {
    if (clientWs.readyState !== WebSocket.OPEN) return false;
    if (clientWs.bufferedAmount > backpressureConfig.maxClientAudioBufferedBytes) {
      return dropDownstreamAudioForBackpressure();
    }
    try {
      clientWs.send(frame, { binary: true });
      return true;
    } catch {
      return false;
    }
  };

  const resolveEngineSubMode = (
    model: LiveModelId,
    simultaneousSpeech: boolean
  ): string => {
    const supportsSimultaneousSubMode =
      model === 'soniox_sts_v6' ||
      model === 'soniox_gemini_polish' ||
      model === 'soniox-direct';
    return simultaneousSpeech && supportsSimultaneousSubMode
      ? 'simultaneous'
      : model === 'soniox_gemini_polish'
      ? 'register_polished'
      : model === 'soniox_sts_v6'
      ? 'fast_direct'
      : model === 'gemini_live_translate'
      ? 'expressive_s2s'
      : model === 'gemini-live-duplex-1'
      ? 'full_duplex_beta'
      : model === 'apple_offline'
      ? 'apple_offline'
      : model === 'gemini-live-1'
      ? 'native_voice'
      : model === 'gemini-live-1-full'
      ? 'native_full_s2s'
      : 'legacy';
  };

  const sendDevConfigAck = (
    ack: LiveDevConfigUpdateResult | void | null | undefined
  ) => {
    if (!ack) return;
    sendJson({
      type: 'devConfigAck',
      appliedDevConfig: ack.appliedDevConfig,
      pendingRestartKeys: ack.pendingRestartKeys,
    });
  };

  const captureBridgeUsageStats = () => {
    try {
      const stats = activeBridge?.getUsageStats?.();
      if (stats) lastBridgeUsageStats = stats;
    } catch {
      // Telemetry must never affect teardown
    }
  };

  const emitUsageSessionEnd = (closeCode: number) => {
    if (!readySent || usageSessionEnded) return;
    usageSessionEnded = true;
    captureBridgeUsageStats();
    const stats = lastBridgeUsageStats ?? localUsageStats;
    const bridgeDropChunks = (
      stats as UsageSessionStats & { clientAudioDropChunks?: number }
    ).clientAudioDropChunks;
    const clientAudioDropChunks =
      typeof bridgeDropChunks === 'number' &&
      Number.isFinite(bridgeDropChunks) &&
      bridgeDropChunks > 0
        ? Math.max(droppedClientAudioChunks, Math.floor(bridgeDropChunks))
        : droppedClientAudioChunks;
    emitUsageTelemetry('session_end', {
      sid: usageSid,
      mode: turnMode,
      durSec: Math.round(((Date.now() - connectionStartedAt) / 1000) * 10) / 10,
      turns: stats.turns,
      emptyTurns: stats.emptyTurns,
      droppedTurns: stats.droppedTurns,
      rescuedTurns: stats.rescuedTurns,
      polishedTurns: stats.polishedTurns,
      trivialSkips: stats.trivialSkips,
      sttRotations: stats.sttRotations,
      sttReconnects: stats.sttReconnects,
      echoDrops: stats.echoDrops,
      ttsFallbacks: stats.ttsFallbacks,
      aecFlips: stats.aecFlips,
      clauseSeals: stats.clauseSeals,
      gathering: Boolean(params.gatheringMode),
      voiceToggles: stats.voiceOutputToggles,
      clientAudioDropChunks,
      rxAudioFrames,
      rxNonSilentFrames,
      rxAudioBytes,
      closeOrigin,
      ...(params.gatheringMode
        ? {
            gatheringSpeakers: stats.gatheringSpeakers,
            gatheringClones: stats.gatheringClones,
            gatheringCloneFails: stats.gatheringCloneFails,
          }
        : {}),
      closeCode,
    });
  };

  const closeBridge = () => {
    captureBridgeUsageStats();
    const bridge = activeBridge;
    activeBridge = null;
    if (!bridge) return;
    try {
      bridge.close();
    } catch {
      // Ignore bridge close errors
    }
  };

  const applySessionInitToActiveBridge = (
    bridge: SonioxLiveBridgeController,
    sanitized: ReturnType<typeof sanitizeSessionInitFrame>
  ) => {
    const memoryUpdate: {
      speakerMemory?: NonNullable<typeof sanitized.speakerMemory>;
      sessionGlossary?: string;
      scenePreset?: NonNullable<typeof sanitized.scenePreset>;
      pausePacing?: NonNullable<typeof sanitized.pausePacing>;
      simultaneousSpeech?: boolean;
    } = {};
    if (sanitized.speakerMemory) {
      memoryUpdate.speakerMemory = sanitized.speakerMemory;
    }
    if (sanitized.sessionGlossary !== undefined) {
      memoryUpdate.sessionGlossary = sanitized.sessionGlossary;
    }
    if (sanitized.scenePreset) {
      memoryUpdate.scenePreset = sanitized.scenePreset;
    }
    if (sanitized.pausePacing) {
      memoryUpdate.pausePacing = sanitized.pausePacing;
    }
    if (typeof sanitized.simultaneousSpeech === 'boolean') {
      memoryUpdate.simultaneousSpeech = sanitized.simultaneousSpeech;
    }
    if (Object.keys(memoryUpdate).length > 0) {
      sendDevConfigAck(bridge.updateMemory?.(memoryUpdate));
    }
    if (sanitized.recentContext.length > 0) {
      bridge.onContextSeed(sanitized.recentContext);
    }
    if (sanitized.partnerProfile) {
      sendDevConfigAck(
        bridge.updatePartnerProfile?.(sanitized.partnerProfile)
      );
    }
    if (sanitized.devConfig && isClientDevConfigEnabled()) {
      const ack = bridge.updateDevConfig?.(sanitized.devConfig) ?? {
        appliedDevConfig: sanitized.devConfig,
        pendingRestartKeys: [],
      };
      sendJson({
        type: 'devConfigAck',
        appliedDevConfig: ack.appliedDevConfig,
        pendingRestartKeys: ack.pendingRestartKeys,
      });
    }
  };

  let missedClientPongs = 0;
  clientWs.on('pong', () => {
    missedClientPongs = 0;
  });

  const keepaliveInterval = setInterval(() => {
    if (clientWs.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    const idleLimitMs =
      turnMode === 'auto'
        ? AUTO_LIVE_IDLE_TIMEOUT_MS
        : MANUAL_LIVE_IDLE_TIMEOUT_MS;
    const maxAgeLimitMs = resolveLiveMaxSessionAgeMs(turnMode);

    if (now - lastActivityAt >= idleLimitMs) {
      clientClosed = true;
      closeOrigin = 'idle_timeout';
      clearInterval(keepaliveInterval);
      sendJson({
        type: 'error',
        error:
          turnMode === 'auto'
            ? 'Auto Live paused after 15 minutes of silence. Tap Live to resume.'
            : 'Live session paused after 15 minutes of inactivity.',
        fatal: true,
      });
      closeBridge();
      try {
        clientWs.close(WS_CLOSE_NORMAL, 'Idle timeout');
      } catch {
        // Ignore close race
      }
      return;
    }

    if (maxAgeLimitMs > 0 && now - sessionStartedAt >= maxAgeLimitMs) {
      clientClosed = true;
      closeOrigin = 'idle_timeout';
      clearInterval(keepaliveInterval);
      sendJson({
        type: 'error',
        error:
          turnMode === 'auto'
            ? 'Auto Live session reached the 90-minute limit. Tap Live to start a fresh session.'
            : 'Live session reached its time limit. Please tap again to continue.',
        fatal: true,
      });
      closeBridge();
      try {
        clientWs.close(WS_CLOSE_NORMAL, 'Max session age');
      } catch {
        // Ignore close race
      }
      return;
    }

    missedClientPongs += 1;
    if (missedClientPongs >= 2) {
      clientClosed = true;
      closeOrigin = 'server_ping';
      clearInterval(keepaliveInterval);
      closeBridge();
      try {
        clientWs.terminate();
      } catch {
        // Ignore terminate race
      }
      return;
    }

    try {
      clientWs.ping();
    } catch {
      // Next tick or close handles dead socket
    }
  }, CLIENT_PING_INTERVAL_MS);
  keepaliveInterval.unref?.();

  const teardownClient = () => {
    clientClosed = true;
    resolveSessionInit?.();
    resolveSessionInit = null;
    pendingGatheringSpeakerUpdates.clear();
    pendingPreReadyDevConfigUpdate = null;
    pendingPreReadyControlFrames.length = 0;
    pendingLateSessionInit = null;
    turnMetricsById.clear();
    clearInterval(keepaliveInterval);
    emitUsageSessionEnd(sessionCloseCode ?? 0);
    closeBridge();
  };

  clientWs.on('error', (err) => {
    if (closeOrigin === 'unknown') closeOrigin = 'client';
    console.warn(
      '[LiveBridge] Client WebSocket error:',
      err instanceof Error ? err.message : err
    );
    teardownClient();
  });

  clientWs.on('close', (code) => {
    if (sessionCloseCode === undefined) sessionCloseCode = code;
    if (closeOrigin === 'unknown') closeOrigin = 'client';
    teardownClient();
  });

  const handleBinaryClientFrame = (raw: WebSocket.RawData) => {
      try {
        if (!protocolGuard.isSetupComplete()) {
          logBinaryFrameRejected('setup not complete');
          return;
        }
        if (
          !activeBridge ||
          typeof activeBridge.sendBinaryAudioFrame !== 'function'
        ) {
          logBinaryFrameRejected('binary audio is not active');
          return;
        }
        const binaryFrame = Buffer.isBuffer(raw)
          ? raw
          : Array.isArray(raw)
            ? raw
            : Buffer.from(raw);
        const parsedForMetrics = parseLiveBinaryAudioFrame(binaryFrame);
        if (parsedForMetrics.ok) {
          rxAudioFrames += 1;
          rxAudioBytes += parsedForMetrics.payloadBytes;
          if (isNonSilentPcm16Buffer(parsedForMetrics.pcm)) {
            rxNonSilentFrames += 1;
          }
        }
        const result = activeBridge.sendBinaryAudioFrame(binaryFrame);
        if (!result.accepted) {
          logBinaryFrameRejected(result.reason);
          if (result.reason === 'rate_limited') {
            const now = Date.now();
            if (
              now - lastBinaryRateLimitHealthAt >=
              BINARY_AUDIO_RATE_LIMIT_HEALTH_THROTTLE_MS
            ) {
              lastBinaryRateLimitHealthAt = now;
              sendJson({
                type: 'health',
                code: 'queue_busy',
                severity: 'warn',
                message:
                  'Audio burst exceeded live rate limit — resynchronizing stream.',
                detail: 'binaryAudio=rate_limited',
              });
            }
          }
          return;
        }
        protocolGuard.recordBinaryAudioBytes(result.payloadBytes);
        markActivity();
      } catch (err) {
        logBinaryFrameRejected(
          err instanceof Error ? err.message : 'invalid binary frame'
        );
      }
      return;
  };

  const handleJsonClientFrame = (raw: WebSocket.RawData) => {
    try {
      const parsed: unknown = JSON.parse(wsRawDataToUtf8(raw));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const msg = parsed as ClientLiveFrame;

      if ('type' in msg && msg.type === 'sessionInit') {
        if (!sessionInitReceived) {
          sessionInitReceived = true;
          const sanitized = sanitizeSessionInitFrame(msg);
          if (sanitized.enSpeakerName) params.enSpeakerName = sanitized.enSpeakerName;
          if (sanitized.thSpeakerName) params.thSpeakerName = sanitized.thSpeakerName;
          if (sanitized.speakerMemory) params.speakerMemory = sanitized.speakerMemory;
          if (sanitized.recentContext.length > 0) {
            params.recentContext = sanitized.recentContext;
          }
          if (sanitized.scenePreset) params.scenePreset = sanitized.scenePreset;
          if (sanitized.sessionGlossary !== undefined) {
            params.sessionGlossary = sanitized.sessionGlossary;
          }
          if (sanitized.pausePacing) params.pausePacing = sanitized.pausePacing;
          if (typeof sanitized.simultaneousSpeech === 'boolean') {
            params.simultaneousSpeech = sanitized.simultaneousSpeech;
          }
          if (sanitized.partnerProfile) {
            params.partnerProfile = sanitized.partnerProfile;
          }
          if (sanitized.devConfig && isClientDevConfigEnabled()) {
            params.devConfig = sanitized.devConfig;
          }
          if (activeBridge) {
            applySessionInitToActiveBridge(activeBridge, sanitized);
          } else if (bridgeConnectStarted) {
            // Bridge handshake is in flight: replay these updates as soon as
            // the controller exists so sessionInit is never lost.
            pendingLateSessionInit = sanitized;
          }
          resolveSessionInit?.();
          resolveSessionInit = null;
        }
        return;
      }

      if (
        !protocolGuard.isSetupComplete() &&
        'type' in msg &&
        msg.type === 'devConfigUpdate'
      ) {
        if (!isClientDevConfigEnabled()) {
          sendJson({
            type: 'devConfigAck',
            appliedDevConfig: {},
            pendingRestartKeys: [],
          });
          return;
        }
        const sanitized = sanitizeDevConfigUpdateFrame(msg);
        if (sanitized !== undefined) {
          pendingPreReadyDevConfigUpdate = sanitized;
        }
        return;
      }

      if (
        !protocolGuard.isSetupComplete() &&
        'type' in msg &&
        msg.type === 'gatheringSpeakerUpdate'
      ) {
        const sanitized = sanitizeGatheringSpeakerUpdateFrame(msg);
        if (sanitized) {
          const existing = pendingGatheringSpeakerUpdates.get(
            sanitized.speakerId
          );
          if (
            existing ||
            pendingGatheringSpeakerUpdates.size <
              MAX_PENDING_GATHERING_SPEAKER_UPDATES
          ) {
            pendingGatheringSpeakerUpdates.set(sanitized.speakerId, {
              speakerId: sanitized.speakerId,
              ...(existing?.customName !== undefined
                ? { customName: existing.customName }
                : {}),
              ...(existing?.gender !== undefined
                ? { gender: existing.gender }
                : {}),
              ...(sanitized.customName !== undefined
                ? { customName: sanitized.customName }
                : {}),
              ...(sanitized.gender !== undefined
                ? { gender: sanitized.gender }
                : {}),
            });
          }
        }
        return;
      }

      if (
        !protocolGuard.isSetupComplete() &&
        'type' in msg &&
        PRE_READY_CONTROL_TYPES.has(msg.type)
      ) {
        // Buffer control frames sent between sessionInit and ready instead of blackholing them.
        if (
          pendingPreReadyControlFrames.length <
          MAX_PENDING_PRE_READY_CONTROL_FRAMES
        ) {
          pendingPreReadyControlFrames.push(msg);
        }
        return;
      }

      const result = protocolGuard.handleClientFrame(msg);
      if (result.emitPong) {
        sendJson({ type: 'pong' });
        return;
      }
      if (result.emitEmptyTurnComplete) {
        sendJson({ type: 'turnComplete', empty: true });
        return;
      }
      if (result.genderUpdate) {
        params.enSpeakerGender = result.genderUpdate.enSpeakerGender;
        params.thSpeakerGender = result.genderUpdate.thSpeakerGender;
        sendDevConfigAck(
          activeBridge?.onGenderUpdate(
            result.genderUpdate.enSpeakerGender,
            result.genderUpdate.thSpeakerGender
          )
        );
        return;
      }
      if (typeof result.voiceOutputMuted === 'boolean') {
        params.textOnly = result.voiceOutputMuted;
        activeBridge?.onVoiceOutputUpdate(result.voiceOutputMuted);
        return;
      }
      if (result.contextSeed) {
        params.recentContext = result.contextSeed;
        activeBridge?.onContextSeed(result.contextSeed, {
          replaceLiveTurns: true,
        });
        return;
      }
      if (result.toneUpdate) {
        params.tone = result.toneUpdate;
        sendDevConfigAck(activeBridge?.onToneUpdate(result.toneUpdate));
        return;
      }
      if (result.memoryUpdate) {
        if (result.memoryUpdate.speakerMemory) {
          params.speakerMemory = result.memoryUpdate.speakerMemory;
        }
        if (result.memoryUpdate.sessionGlossary !== undefined) {
          params.sessionGlossary = result.memoryUpdate.sessionGlossary;
        }
        if (result.memoryUpdate.scenePreset) {
          params.scenePreset = result.memoryUpdate.scenePreset;
        }
        if (result.memoryUpdate.pausePacing) {
          params.pausePacing = result.memoryUpdate.pausePacing;
        }
        if (typeof result.memoryUpdate.simultaneousSpeech === 'boolean') {
          params.simultaneousSpeech = result.memoryUpdate.simultaneousSpeech;
        }
        sendDevConfigAck(activeBridge?.updateMemory?.(result.memoryUpdate));
        return;
      }
      if (result.ambientUpdate) {
        if (typeof result.ambientUpdate.ambientNoisy === 'boolean') {
          params.ambientNoisy = result.ambientUpdate.ambientNoisy;
        }
        if (typeof result.ambientUpdate.outputIsolated === 'boolean') {
          params.outputIsolated = result.ambientUpdate.outputIsolated;
        }
        activeBridge?.updateAmbient?.(result.ambientUpdate);
        return;
      }
      if (result.gatheringSpeakerUpdate) {
        markActivity();
        activeBridge?.updateGatheringSpeaker?.(result.gatheringSpeakerUpdate);
        return;
      }
      if (result.devConfigUpdate !== undefined) {
        markActivity();
        if (!isClientDevConfigEnabled()) {
          sendJson({
            type: 'devConfigAck',
            appliedDevConfig: {},
            pendingRestartKeys: [],
          });
          return;
        }
        params.devConfig =
          Object.keys(result.devConfigUpdate).length > 0
            ? result.devConfigUpdate
            : undefined;
        const ack = activeBridge?.updateDevConfig?.(result.devConfigUpdate) ?? {
          appliedDevConfig: result.devConfigUpdate,
          pendingRestartKeys: [],
        };
        sendJson({
          type: 'devConfigAck',
          appliedDevConfig: ack.appliedDevConfig,
          pendingRestartKeys: ack.pendingRestartKeys,
        });
        return;
      }
      if (!activeBridge) return;
      if (result.cancelPlayback) {
        activeBridge.onCancelPlayback(result.cancelPlayback.turnId);
        return;
      }
      if (result.playbackState) {
        activeBridge.onPlaybackState(result.playbackState);
        return;
      }
      if (result.partnerProfileUpdate !== undefined) {
        params.partnerProfile = result.partnerProfileUpdate ?? undefined;
        sendDevConfigAck(
          activeBridge.updatePartnerProfile?.(result.partnerProfileUpdate)
        );
        return;
      }
      if (result.playbackProgress) {
        activeBridge.onPlaybackProgress?.(result.playbackProgress);
        return;
      }
      for (const payload of result.inputs) {
        if ('audio' in payload && payload.audio.data) {
          // Valid JSON audio keeps the session alive just like binary KPA1 frames.
          markActivity();
          rxAudioFrames += 1;
          const pcm = Buffer.from(payload.audio.data, 'base64');
          rxAudioBytes += pcm.length;
          if (isNonSilentPcm16Buffer(pcm)) {
            rxNonSilentFrames += 1;
          }
          activeBridge.sendAudioBase64(payload.audio.data);
        } else if ('activityEnd' in payload) {
          activeBridge.onActivityEnd();
        } else if ('audioStreamEnd' in payload) {
          activeBridge.onAudioStreamEnd();
        }
      }
    } catch (err) {
      console.warn(
        '[LiveBridge] Ignored client frame error:',
        err instanceof Error ? err.message : err
      );
    }
  };

  clientWs.on('message', (raw, isBinary) => {
    missedClientPongs = 0;
    if (isBinary) {
      handleBinaryClientFrame(raw);
      return;
    }
    handleJsonClientFrame(raw);
  });

  const handleBridgeClose = (code: number, reason: string) => {
    if (closingDown) return;
    closingDown = true;
    if (closeOrigin === 'unknown') closeOrigin = 'server_error';
    if (sessionCloseCode === undefined && code > 0) {
      sessionCloseCode = code;
    }
    if (code && code !== 1000) {
      console.error(
        `[SonioxBridge close]`,
        activeLiveModel,
        direction,
        turnMode,
        `code=${code}`,
        reason
      );
    }
    closeBridge();
    if (!clientClosed && clientWs.readyState === WebSocket.OPEN) {
      clearInterval(keepaliveInterval);
      let closeCode: number = WS_CLOSE_NORMAL;
      if (code && code !== 1000 && reason) {
        const mapped = mapSonioxBridgeError(new Error(reason));
        closeCode = mapped.fatal
          ? WS_CLOSE_POLICY_VIOLATION
          : WS_CLOSE_INTERNAL_ERROR;
        sendJson({
          type: 'error',
          error: mapped.message,
          ...(mapped.fatal ? { fatal: true } : {}),
        });
      } else if (code && code !== 1000) {
        closeCode = WS_CLOSE_INTERNAL_ERROR;
      }
      try {
        clientWs.close(closeCode);
      } catch {
        // Ignore close race
      }
    }
  };

  const flushPreReadyBuffers = () => {
    if (
      !clientClosed &&
      clientWs.readyState === WebSocket.OPEN &&
      pendingPreReadyControlFrames.length > 0
    ) {
      const queuedControls = pendingPreReadyControlFrames.splice(0);
      for (const queued of queuedControls) {
        try {
          clientWs.emit('message', Buffer.from(JSON.stringify(queued)));
        } catch {
          // Ignore malformed buffered control frame
        }
      }
    }
    if (
      !clientClosed &&
      clientWs.readyState === WebSocket.OPEN &&
      pendingPreReadyDevConfigUpdate !== null
    ) {
      const queuedDevConfig = pendingPreReadyDevConfigUpdate;
      pendingPreReadyDevConfigUpdate = null;
      if (!isClientDevConfigEnabled()) {
        sendJson({
          type: 'devConfigAck',
          appliedDevConfig: {},
          pendingRestartKeys: [],
        });
      } else {
        params.devConfig =
          Object.keys(queuedDevConfig).length > 0 ? queuedDevConfig : undefined;
        const ack = activeBridge?.updateDevConfig?.(queuedDevConfig) ?? {
          appliedDevConfig: queuedDevConfig,
          pendingRestartKeys: [],
        };
        sendJson({
          type: 'devConfigAck',
          appliedDevConfig: ack.appliedDevConfig,
          pendingRestartKeys: ack.pendingRestartKeys,
        });
      }
    }
    if (
      !clientClosed &&
      clientWs.readyState === WebSocket.OPEN &&
      pendingGatheringSpeakerUpdates.size > 0
    ) {
      const queuedUpdates = Array.from(pendingGatheringSpeakerUpdates.values());
      pendingGatheringSpeakerUpdates.clear();
      for (const update of queuedUpdates) {
        activeBridge?.updateGatheringSpeaker?.(update);
      }
    }
  };

  try {
    if (
      params.awaitInit &&
      !sessionInitReceived &&
      !clientClosed &&
      clientWs.readyState === WebSocket.OPEN
    ) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          resolveSessionInit = null;
          resolve();
        }, SESSION_INIT_WAIT_MS);
        resolveSessionInit = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    if (clientClosed || clientWs.readyState !== WebSocket.OPEN) {
      teardownClient();
      return;
    }

    const keyValidation = validateEngineProviderKeys(params, keyReaders);
    if (!keyValidation.ok) {
      closeOrigin = 'server_error';
      clearInterval(keepaliveInterval);
      sendJson({
        type: 'error',
        error: keyValidation.errorMessage,
        fatal: true,
      });
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.close(WS_CLOSE_POLICY_VIOLATION, keyValidation.closeReason);
      }
      return;
    }

    // Register/supersede any older zombie session from the same client instance
    // only after sessionInit + provider key validation succeeded.
    registerClientInstanceTakeover();

    activeLiveModel = keyValidation.effectiveLiveModel;
    const effectiveLiveTts = keyValidation.effectiveLiveTts;
    const effectiveLiveStt = keyValidation.effectiveLiveStt;

    bridgeConnectStarted = true;
    const bridge = await connectUnified({
      apiKey: keyValidation.sonioxKey,
      ...(keyValidation.geminiKey
        ? { geminiApiKey: keyValidation.geminiKey }
        : {}),
      telemetrySid: usageSid,
      binaryAudio: params.binaryAudio,
      params: {
        direction: params.direction,
        partnerLang: params.partnerLang,
        turnMode: params.turnMode,
        tone: params.tone,
        textOnly: params.textOnly,
        liveModel: activeLiveModel,
        liveTts: effectiveLiveTts,
        ...(effectiveLiveStt ? { liveStt: effectiveLiveStt } : {}),
        inputSampleRate: params.inputSampleRate,
        scenePreset: params.scenePreset,
        sessionGlossary: params.sessionGlossary,
        pausePacing: params.pausePacing,
        ambientNoisy: params.ambientNoisy,
        simultaneousSpeech: params.simultaneousSpeech,
        outputIsolated: params.outputIsolated,
        enableSpeakerDiarization:
          params.gatheringMode ||
          process.env.SONIOX_ENABLE_SPEAKER_DIARIZATION === '1',
        gatheringMode: params.gatheringMode,
        gatheringAutoClone: params.gatheringAutoClone,
        voiceAutoMatch: params.voiceAutoMatch,
        enSpeakerGender: params.enSpeakerGender,
        thSpeakerGender: params.thSpeakerGender,
        enSpeakerName: params.enSpeakerName,
        thSpeakerName: params.thSpeakerName,
        ...(params.enVoiceId ? { enVoiceId: params.enVoiceId } : {}),
        ...(params.thVoiceId ? { thVoiceId: params.thVoiceId } : {}),
        recentContext: params.recentContext,
        speakerMemory: params.speakerMemory,
        ...(params.partnerProfile
          ? { partnerProfile: params.partnerProfile }
          : {}),
        ...(params.devConfig ? { devConfig: params.devConfig } : {}),
      },
      canUseGeminiFallback: () =>
        isGeminiConfigured(keyReaders.readGeminiKey()),
      isAborted: () => clientClosed || clientWs.readyState !== WebSocket.OPEN,
      onInputTranscript: (
        text: string,
        turnId: number,
        meta?: LiveInputTranscriptMeta
      ) => {
        markActivity();
        recordTurnMetricInput(turnId, meta);
        sendJson({
          type: 'inputTranscript',
          text,
          turnId,
          turn_seq: turnId,
          ...(meta?.sourceLang ? { sourceLang: meta.sourceLang } : {}),
          ...(meta?.targetLang ? { targetLang: meta.targetLang } : {}),
          ...(meta?.provisional ? { provisional: true } : {}),
          ...(typeof meta?.avgConfidence === 'number' &&
          Number.isFinite(meta.avgConfidence)
            ? { avgConfidence: meta.avgConfidence }
            : {}),
          ...(Array.isArray(meta?.uncertainSpans) &&
          meta.uncertainSpans.length > 0
            ? { uncertainSpans: meta.uncertainSpans }
            : {}),
          ...(typeof meta?.speakingRateWpm === 'number' &&
          Number.isFinite(meta.speakingRateWpm)
            ? { speakingRateWpm: meta.speakingRateWpm }
            : {}),
          ...(meta?.echoFiltered ? { echoFiltered: true } : {}),
          ...(meta?.speakerId ? { speakerId: meta.speakerId } : {}),
          ...(meta?.speakerLabel ? { speakerLabel: meta.speakerLabel } : {}),
          ...(typeof meta?.speakerColorIndex === 'number' &&
          Number.isFinite(meta.speakerColorIndex)
            ? { speakerColorIndex: meta.speakerColorIndex }
            : {}),
          ...(meta?.speakerVoiceStatus
            ? { speakerVoiceStatus: meta.speakerVoiceStatus }
            : {}),
        });
      },
      onOutputTranscript: (
        text: string,
        turnId: number,
        langs?: { sourceLang: LanguageCode; targetLang: LanguageCode },
        outputOptions?: { replaceText?: string }
      ) => {
        markActivity();
        recordTurnMetricOutput(turnId, langs);
        const replaceText =
          typeof outputOptions?.replaceText === 'string' && outputOptions.replaceText
            ? outputOptions.replaceText
            : undefined;
        sendJson({
          type: 'outputTranscript',
          text: replaceText ? '' : text,
          ...(replaceText ? { replaceText } : {}),
          turnId,
          turn_seq: turnId,
          ...(langs
            ? { sourceLang: langs.sourceLang, targetLang: langs.targetLang }
            : {}),
        });
      },
      onAudioChunk: (audio: string, turnId: number, targetLang?: LanguageCode) => {
        recordTurnMetricOutput(turnId, targetLang ? { targetLang } : undefined);
        if (params.binaryTts) {
          const pcm = Buffer.from(audio, 'base64');
          const binaryFrame = encodeLiveBinaryTtsFrame({
            pcm,
            turnId,
            ...(targetLang ? { targetLang } : {}),
          });
          if (binaryFrame) {
            return sendBinaryFrame(binaryFrame);
          }
        }
        return sendJson({
          type: 'audio',
          audio,
          turnId,
          ...(targetLang ? { targetLang } : {}),
        });
      },
      onTurnComplete: (
        empty: boolean | undefined,
        turnId: number,
        meta?: LiveTurnCompleteMeta
      ) => {
        localUsageStats.turns += 1;
        if (empty) localUsageStats.emptyTurns += 1;
        recordTurnMetricComplete(turnId, empty);
        if (!empty) markActivity();
        protocolGuard.onServerTurnEnded();
        sendJson({
          type: 'turnComplete',
          ...(empty ? { empty: true } : {}),
          turnId,
          turn_seq: turnId,
          ...(meta?.sourceLang ? { sourceLang: meta.sourceLang } : {}),
          ...(meta?.targetLang ? { targetLang: meta.targetLang } : {}),
          ...(meta?.echoFiltered ? { echoFiltered: true } : {}),
          ...(typeof meta?.avgConfidence === 'number' &&
          Number.isFinite(meta.avgConfidence)
            ? { avgConfidence: meta.avgConfidence }
            : {}),
          ...(Array.isArray(meta?.uncertainSpans) &&
          meta.uncertainSpans.length > 0
            ? { uncertainSpans: meta.uncertainSpans }
            : {}),
          ...(typeof meta?.speakingRateWpm === 'number' &&
          Number.isFinite(meta.speakingRateWpm)
            ? { speakingRateWpm: meta.speakingRateWpm }
            : {}),
          ...(meta?.speakerId ? { speakerId: meta.speakerId } : {}),
          ...(meta?.speakerLabel ? { speakerLabel: meta.speakerLabel } : {}),
          ...(typeof meta?.speakerColorIndex === 'number' &&
          Number.isFinite(meta.speakerColorIndex)
            ? { speakerColorIndex: meta.speakerColorIndex }
            : {}),
          ...(meta?.speakerVoiceStatus
            ? { speakerVoiceStatus: meta.speakerVoiceStatus }
            : {}),
          ...(meta?.telemetry ? { telemetry: meta.telemetry } : {}),
        });
      },
      onTurnProgress: (turnId: number) => {
        sendJson({ type: 'turnProgress', turnId });
      },
      onBargeIn: (event: LiveBargeInEvent) => {
        markActivity();
        sendJson({
          type: 'bargeIn',
          ...(typeof event.turnId === 'number' ? { turnId: event.turnId } : {}),
          ...(event.sourceLang ? { sourceLang: event.sourceLang } : {}),
          ...(event.text ? { text: event.text } : {}),
        });
      },
      onHealthEvent: (event: LiveHealthEvent) => {
        if (event.code === 'tts_fallback') {
          localUsageStats.ttsFallbacks += 1;
        }
        if (event.code === 'asr_stall') {
          const cause = deriveStallCauseFromDetail(event.detail);
          emitActionableLog(
            `asr_stall:${cause}`,
            `[LiveBridge] asr_stall sid=${usageSid} cause=${cause}`
          );
        }
        sendJson({
          type: 'health',
          code: event.code,
          severity: event.severity,
          ...(event.message ? { message: event.message } : {}),
          ...(event.detail ? { detail: event.detail } : {}),
        });
      },
      onGuardrailEvent: (event: LiveGuardrailEvent) => {
        const safeReason = sanitizeLogToken(event.reason);
        const safeAction = sanitizeLogToken(event.action);
        emitActionableLog(
          `guardrail:${safeReason}:${safeAction}`,
          `[LiveBridge] guardrail_event sid=${usageSid} turnId=${
            typeof event.turnId === 'number' ? event.turnId : 'none'
          } reason=${safeReason} action=${safeAction}`
        );
        sendJson({
          type: 'guardrail_event',
          reason: event.reason,
          action: event.action,
          ...(typeof event.turnId === 'number' ? { turnId: event.turnId } : {}),
          ...(event.targetLang ? { targetLang: event.targetLang } : {}),
          ...(event.detail ? { detail: event.detail } : {}),
          atMs: event.atMs ?? Date.now(),
        });
      },
      onTurnTelemetry: (telemetry: LiveTurnTelemetry) => {
        sendJson({
          type: 'devTelemetry',
          telemetry,
        });
      },
      onGatheringSpeaker: (speaker: GatheringSpeakerProfile) => {
        markActivity();
        sendJson({
          type: 'gatheringSpeaker',
          speaker,
        });
      },
      onRuntimeError: (message: string) => {
        console.error(
          `[SonioxBridge error]`,
          activeLiveModel,
          direction,
          message
        );
        const mapped = mapSonioxBridgeError(new Error(message));
        const isMappedRuntimeError =
          mapped.fatal ||
          /429|rate limit|rate_limit_error|quota|\b529\b|overloaded|overloaded_error|busy|timeout|timed out/i.test(
            message
          );
        sendJson({
          type: 'error',
          error: isMappedRuntimeError
            ? mapped.message
            : 'Live voice stream interrupted. Please try again.',
          ...(mapped.fatal ? { fatal: true } : {}),
        });
      },
      onRuntimeClose: handleBridgeClose,
    });

    if (clientClosed || clientWs.readyState !== WebSocket.OPEN) {
      bridge.close();
      return;
    }

    activeBridge = bridge;
    if (pendingLateSessionInit) {
      const lateInit = pendingLateSessionInit;
      pendingLateSessionInit = null;
      applySessionInitToActiveBridge(bridge, lateInit);
    }
    protocolGuard.markSetupComplete();
    const buildReadyFrame = (
      bridgeController: SonioxLiveBridgeController,
      engineSubMode: string,
      sttRegion: string | null,
      appliedDevConfig: Partial<ServerDevConfig> | undefined
    ): Record<string, unknown> => ({
      type: 'ready',
      sid: usageSid,
      direction,
      turnMode,
      tone,
      model: bridgeController.model,
      engine: activeLiveModel,
      engineSubMode,
      liveModel: activeLiveModel,
      liveTts: effectiveLiveTts,
      ...(effectiveLiveStt ? { liveStt: effectiveLiveStt } : {}),
      proModel: activeLiveModel,
      proTts: effectiveLiveTts,
      binaryAudio: bridgeController.binaryAudio === true,
      ...(params.binaryTts ? { binaryTts: true } : {}),
      ...(bridgeController.binaryAudioCapability
        ? { binaryAudioCapability: bridgeController.binaryAudioCapability }
        : {}),
      ...(sttRegion ? { sttRegion } : {}),
      ...(appliedDevConfig && Object.keys(appliedDevConfig).length > 0
        ? { appliedDevConfig }
        : {}),
    });
    if (!readySent && clientWs.readyState === WebSocket.OPEN) {
      readySent = true;
      const sttRegion = bridge.getSttRegion?.() ?? null;
      const appliedDevConfig = isClientDevConfigEnabled()
        ? bridge.getAppliedDevConfig?.() ?? params.devConfig
        : undefined;
      const engineSubMode = resolveEngineSubMode(
        activeLiveModel,
        params.simultaneousSpeech
      );
      sendJson(
        buildReadyFrame(bridge, engineSubMode, sttRegion, appliedDevConfig)
      );
      emitUsageTelemetry('session_start', {
        sid: usageSid,
        mode: turnMode,
        dir: direction,
        partner: params.partnerLang,
        model: activeLiveModel,
        tts: effectiveLiveTts,
        binaryAudio: bridge.binaryAudio === true,
        binaryTts: params.binaryTts,
        region: sttRegion ?? 'unknown',
        gathering: Boolean(params.gatheringMode),
        textOnly: Boolean(params.textOnly),
        handshakeMs: Math.max(0, Date.now() - connectionStartedAt),
      });
    }
    flushPreReadyBuffers();
  } catch (err) {
    closeOrigin = 'server_error';
    clearInterval(keepaliveInterval);
    closeBridge();
    const errMessage = err instanceof Error ? err.message : err;
    if (clientClosed || clientWs.readyState !== WebSocket.OPEN) {
      console.info(
        '[LiveBridge] Session setup aborted after client disconnect:',
        activeLiveModel,
        direction,
        errMessage
      );
      return;
    }
    console.error(
      '[LiveBridge] Session setup failed:',
      activeLiveModel,
      direction,
      errMessage
    );
    const mapped = mapSonioxBridgeError(err);
    sendJson({
      type: 'error',
      error: mapped.message,
      ...(mapped.fatal ? { fatal: true } : {}),
    });
    try {
      clientWs.close(
        mapped.fatal ? WS_CLOSE_POLICY_VIOLATION : WS_CLOSE_INTERNAL_ERROR
      );
    } catch {
      // Ignore close race
    }
  }
}
