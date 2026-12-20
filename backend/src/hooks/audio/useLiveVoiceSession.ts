import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type {
  AudioTrackDiagnostics,
  LanguageCode,
  LiveDiagnosticsState,
  LiveHealthEvent,
  LiveHealthEventCode,
  LiveModelId,
  LivePausePacing,
  LiveScenePreset,
  LiveTurnTelemetry,
  SpeakerGender,
  SpeakerMemory,
  ToneRegister,
  UncertainSpan,
} from '../../types/translator';
import { parseLiveModel } from '../../utils/liveModels';
import {
  DEFAULT_CLIENT_DEV_CONFIG,
  DEFAULT_SERVER_DEV_CONFIG,
  type ClientDevConfig,
  type ServerDevConfig,
} from '../../utils/devSettings';
import { AudioSpeechProcessor } from '../../utils/audioFilterLogic';
import {
  AdaptiveEchoShield,
  computeFrameRms,
  computePlaybackHardwareTailMs,
  isFullDuplexLiveSession,
} from '../../utils/echoShieldLogic';
import { LiveSpeechGate, type LiveSpeechGateConfig } from '../../utils/liveSpeechGate';
import { sanitizeContextSeedTurns } from '../../utils/liveProtocolLogic';
import {
  LiveTurnBuffer,
  pushTurnAudioChunk,
  takeTurnAudioChunks,
} from '../../utils/liveTurnBuffer';
import {
  NarrowbandRollOffDetector,
  StreamingFloat32Resampler,
  float32ToInt16Base64WithMetrics,
  resolveTargetCaptureSampleRate,
} from '../../utils/audioCodec';
import {
  float32ToInt16Base64,
  isLikelyPlaybackEcho,
  pcm24kChunksToWavDataUrl,
  pcmBase64ToFloat32,
  pcmChunksToWavBase64,
} from '../../utils/translationLogic';
import {
  resolveLiveOutputBusConfig,
  shouldIgnoreUpstreamLiveInterruption,
  shouldResumeAudioContextState,
} from '../../utils/audioPlaybackLogic';
import {
  LIVE_TURN_MAX_TOTAL_MS,
  computeActivityBoundedTimeoutMs,
  computeLivePlaybackWatchdogMs,
  computePlaybackDrainTailMs,
  resolveManualFinishFailsafeMs,
  safeWsSend,
  withTimeout,
} from '../../utils/requestResilience';
import {
  BoundedManualPcmBuffer,
  GET_USER_MEDIA_RETRY_DELAY_MS,
  GET_USER_MEDIA_TIMEOUT_MS,
  MANUAL_MIN_RESCUE_WAV_MS,
  MANUAL_PRE_READY_MAX_MS,
  MANUAL_RESCUE_MAX_MS,
  MIC_CAPTURE_LIVENESS_MS,
  MIC_WORKLET_ATTACH_TIMEOUT_MS,
  MIN_NON_SILENT_MIC_RMS,
  computePcm16FrameDurationMs,
  hasLiveUnmutedAudioTrack,
  resolveManualReadyAction,
  shouldFallbackToScriptProcessor,
  shouldKeepManualAudioFrame,
  shouldMarkAudioContextSuspectOnTurnEnd,
  shouldRecreateAudioContext,
  shouldRecreateAudioContextPostMic,
  shouldRetryGetUserMediaError,
  shouldSwitchManualTurnToLocalCapture,
} from '../../utils/manualTurnResilience';
import {
  AUTO_RECONNECT_MAX_ATTEMPTS,
  HEARTBEAT_INTERVAL_MS,
  LiveSessionHealthMonitor,
  computeAutoReconnectBackoffMs,
  shouldDropStrayAutoInputTranscript,
} from '../../utils/liveHealthMonitor';
import {
  isAutoReconnectDeadlocked,
  resolveVoiceBackgroundAction,
  shouldAttachMicOnLiveReady,
  shouldForceReacquireMicOnWake,
  shouldIgnoreMuteClickAfterUnlock,
  shouldPauseAutoReconnectInBackground,
  shouldProbeSocketInsteadOfReconnectOnWake,
  shouldRecoverOnPageShow,
  shouldTriggerForegroundRecovery,
} from '../../utils/appLifecycleLogic';
import {
  buildLiveWebSocketUrl,
  createSpeechFilterChain,
  createSpeechOutputBus,
  getAudioContextCtor,
  inspectAudioTrackDiagnostics,
  isConfirmedBargeInText,
  isSimultaneousSpeechCapableModel,
  mergeGatheringSpeakerUpdate,
  resolveSimultaneousSpeakerDuckGain,
  parseGatheringSpeakerProfile,
  parseGatheringTurnSpeakerMeta,
  playSilentAudioUnlockProbe,
  resumeAudioContextBounded,
  useScreenWakeLock,
  type ActiveMicTarget,
  type GatheringSpeakerUpdateInput,
  type LiveMemoryUpdate,
  type LiveStartParams,
  type LiveStreamState,
  type LiveStreamUpdate,
  type SpeechOutputBus,
} from './audioUtils';
import { attachMicCaptureNode } from './micCaptureNode';

function parseLiveLanguageCode(value: unknown): LanguageCode | undefined {
  return value === 'en' || value === 'et' || value === 'th' ? value : undefined;
}

const VALID_HEALTH_EVENT_CODES: ReadonlySet<LiveHealthEventCode> = new Set([
  'aec_off',
  'echo_leak',
  'narrowband_bt',
  'mic_clipping',
  'mic_low',
  'speaking_fast',
  'asr_stall',
  'rtf_shedding',
  'queue_busy',
  'model_fallback',
  'tts_fallback',
  'entity_mismatch',
]);

function parseHealthEventCode(value: unknown): LiveHealthEventCode | undefined {
  return typeof value === 'string' &&
    VALID_HEALTH_EVENT_CODES.has(value as LiveHealthEventCode)
    ? (value as LiveHealthEventCode)
    : undefined;
}

function parseOptionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseUncertainSpans(value: unknown): UncertainSpan[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const parsed: UncertainSpan[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Partial<UncertainSpan>;
    if (
      typeof raw.start === 'number' &&
      Number.isFinite(raw.start) &&
      typeof raw.end === 'number' &&
      Number.isFinite(raw.end) &&
      typeof raw.text === 'string' &&
      typeof raw.confidence === 'number' &&
      Number.isFinite(raw.confidence)
    ) {
      parsed.push({
        start: raw.start,
        end: raw.end,
        text: raw.text,
        confidence: raw.confidence,
        ...(typeof raw.isEntityOrNumber === 'boolean'
          ? { isEntityOrNumber: raw.isEntityOrNumber }
          : {}),
      });
    }
  }
  return parsed.length > 0 ? parsed : undefined;
}

function parseLiveTurnTelemetry(raw: unknown): LiveTurnTelemetry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const sttRegion =
    obj.sttRegion === 'eu' || obj.sttRegion === 'global'
      ? obj.sttRegion
      : undefined;
  const sttBackend =
    typeof obj.sttBackend === 'string' && obj.sttBackend.trim()
      ? obj.sttBackend.trim()
      : undefined;
  const turnId = parseOptionalFiniteNumber(obj.turnId);
  const sttLagMs = parseOptionalFiniteNumber(obj.sttLagMs);
  const turnDurationMs = parseOptionalFiniteNumber(obj.turnDurationMs);
  const rawAvgConfidence = parseOptionalFiniteNumber(obj.rawAvgConfidence);
  const calibratedConfidence = parseOptionalFiniteNumber(
    obj.calibratedConfidence
  );
  const mtModel =
    typeof obj.mtModel === 'string' && obj.mtModel.trim()
      ? obj.mtModel.trim()
      : undefined;
  const mtUsedFallback =
    typeof obj.mtUsedFallback === 'boolean' ? obj.mtUsedFallback : undefined;
  const mtTtftMs = parseOptionalFiniteNumber(obj.mtTtftMs);
  const mtDurationMs = parseOptionalFiniteNumber(obj.mtDurationMs);
  const ttsFirstAudioMs = parseOptionalFiniteNumber(obj.ttsFirstAudioMs);
  const e2eMs = parseOptionalFiniteNumber(obj.e2eMs);
  const rtf = parseOptionalFiniteNumber(obj.rtf);
  const rollingMedianRtf = parseOptionalFiniteNumber(obj.rollingMedianRtf);
  const shedLoad = typeof obj.shedLoad === 'boolean' ? obj.shedLoad : undefined;
  const queueDepth = parseOptionalFiniteNumber(obj.queueDepth);
  const dropReason =
    typeof obj.dropReason === 'string' && obj.dropReason.trim()
      ? obj.dropReason.trim()
      : undefined;
  const timestamp = parseOptionalFiniteNumber(obj.timestamp) ?? Date.now();
  return {
    ...(turnId !== undefined ? { turnId } : {}),
    ...(sttBackend ? { sttBackend } : {}),
    ...(sttRegion ? { sttRegion } : {}),
    ...(sttLagMs !== undefined ? { sttLagMs } : {}),
    ...(turnDurationMs !== undefined ? { turnDurationMs } : {}),
    ...(rawAvgConfidence !== undefined ? { rawAvgConfidence } : {}),
    ...(calibratedConfidence !== undefined ? { calibratedConfidence } : {}),
    ...(mtModel ? { mtModel } : {}),
    ...(mtUsedFallback !== undefined ? { mtUsedFallback } : {}),
    ...(mtTtftMs !== undefined ? { mtTtftMs } : {}),
    ...(mtDurationMs !== undefined ? { mtDurationMs } : {}),
    ...(ttsFirstAudioMs !== undefined ? { ttsFirstAudioMs } : {}),
    ...(e2eMs !== undefined ? { e2eMs } : {}),
    ...(rtf !== undefined ? { rtf } : {}),
    ...(rollingMedianRtf !== undefined ? { rollingMedianRtf } : {}),
    ...(shedLoad !== undefined ? { shedLoad } : {}),
    ...(queueDepth !== undefined ? { queueDepth } : {}),
    ...(dropReason ? { dropReason } : {}),
    timestamp,
  };
}

function buildSpeechGateConfigFromDev(
  cfg: ClientDevConfig
): LiveSpeechGateConfig {
  return {
    idleRmsMin:
      cfg.speechGateIdleRmsMin !==
      DEFAULT_CLIENT_DEV_CONFIG.speechGateIdleRmsMin
        ? cfg.speechGateIdleRmsMin
        : undefined,
    idleFloorMult:
      cfg.speechGateIdleFloorMult !==
      DEFAULT_CLIENT_DEV_CONFIG.speechGateIdleFloorMult
        ? cfg.speechGateIdleFloorMult
        : undefined,
    playbackRmsMin:
      cfg.speechGatePlaybackRmsMin !==
      DEFAULT_CLIENT_DEV_CONFIG.speechGatePlaybackRmsMin
        ? cfg.speechGatePlaybackRmsMin
        : undefined,
    hangoverMs: cfg.speechGateHangoverMs,
    playbackHangoverMs: cfg.speechGatePlaybackHangoverMs,
    preRollMs: cfg.speechGatePreRollMs,
  };
}

function areStringArraysEqual(
  a: string[] | undefined,
  b: string[] | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const INITIAL_LIVE_DIAGNOSTICS: LiveDiagnosticsState = {
  track: null,
  snrDb: null,
  clippingRatio: 0,
  micLowWarning: false,
  speakingRateWpm: null,
  speakingFastWarning: false,
  playbackUnderrunCount: 0,
  rtfShedding: false,
  recoveryState: 'none',
  lastHealthEvent: null,
  sessionModel: null,
  sttBackend: null,
  sttRegion: null,
  isFullDuplex: false,
  simultaneousActive: false,
  duplexFallbackReason: null,
  wsRttMs: null,
  captureMode: null,
  activeSources: 0,
  playbackUnderrunGapMs: 0,
  reconnectAttempts: 0,
  clientTtftMs: null,
  clientTtfaMs: null,
  latestTurnTelemetry: null,
  pendingServerRestartKeys: [],
};

function areDiagnosticsEqual(
  a: LiveDiagnosticsState,
  b: LiveDiagnosticsState
): boolean {
  return (
    a.track === b.track &&
    a.snrDb === b.snrDb &&
    a.clippingRatio === b.clippingRatio &&
    a.micLowWarning === b.micLowWarning &&
    a.speakingRateWpm === b.speakingRateWpm &&
    a.speakingFastWarning === b.speakingFastWarning &&
    a.playbackUnderrunCount === b.playbackUnderrunCount &&
    a.rtfShedding === b.rtfShedding &&
    a.recoveryState === b.recoveryState &&
    a.lastHealthEvent === b.lastHealthEvent &&
    a.sessionModel === b.sessionModel &&
    a.sttBackend === b.sttBackend &&
    a.sttRegion === b.sttRegion &&
    a.isFullDuplex === b.isFullDuplex &&
    a.simultaneousActive === b.simultaneousActive &&
    a.duplexFallbackReason === b.duplexFallbackReason &&
    a.wsRttMs === b.wsRttMs &&
    a.frameRms === b.frameRms &&
    a.noiseFloor === b.noiseFloor &&
    a.gateOpen === b.gateOpen &&
    a.shieldReason === b.shieldReason &&
    a.captureMode === b.captureMode &&
    a.activeSources === b.activeSources &&
    a.playbackUnderrunGapMs === b.playbackUnderrunGapMs &&
    a.reconnectAttempts === b.reconnectAttempts &&
    a.clientTtftMs === b.clientTtftMs &&
    a.clientTtfaMs === b.clientTtfaMs &&
    a.latestTurnTelemetry === b.latestTurnTelemetry &&
    areStringArraysEqual(
      a.pendingServerRestartKeys,
      b.pendingServerRestartKeys
    )
  );
}

const DIAGNOSTICS_THROTTLE_MS = 400;
const DIAGNOSTICS_HUD_THROTTLE_MS = 200;
const AMBIENT_UPDATE_THROTTLE_MS = 1_500;
const LOCAL_MIC_HEALTH_COOLDOWN_MS = 15_000;

const AUTO_LIVE_CLIENT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const AUTO_LIVE_CLIENT_MAX_AGE_MS = 90 * 60 * 1000;
const AUTO_PRE_READY_MAX_AGE_MS = 6_000;
const AUTO_PRE_READY_MAX_BYTES = 180_000;
// Keep the browser's outgoing send buffer bounded to ~2s of 16k PCM so a degraded uplink
// drops stale live audio instead of delaying all subsequent speech indefinitely.
const LIVE_AUDIO_WS_BUFFERED_HIGH_WATER_BYTES = 120_000;
const MAX_LIVE_PLAYBACK_BACKLOG_SEC = 4.0;

function sendLiveAudioFrame(
  ws: WebSocket | null | undefined,
  audioBase64: string
): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  if (ws.bufferedAmount > LIVE_AUDIO_WS_BUFFERED_HIGH_WATER_BYTES) return false;
  return safeWsSend(ws, JSON.stringify({ audio: audioBase64 }));
}

interface PreReadyAudioFrame {
  audio: string;
  at: number;
  bytes: number;
}

interface UseLiveVoiceSessionOptions {
  lastNoiseFloorRef: MutableRefObject<number>;
  stopAudioPlayback: () => void;
  isExternalPlaybackActiveRef: MutableRefObject<boolean>;
  externalPlaybackEndedAtRef: MutableRefObject<number>;
  clientDevConfig?: ClientDevConfig;
  serverDevOverrides?: Partial<ServerDevConfig>;
  showDiagnosticsHud?: boolean;
}

/**
 * Manages real-time Gemini 4 Live & Gemini 4 Live Translate voice streaming: single native-rate AudioContext
 * capture + 24kHz PCM playback, transparent high-pass speech capture, full-turn acoustic
 * echo shield with silence clock continuity, and seamless background reconnects.
 */
export function useLiveVoiceSession({
  lastNoiseFloorRef,
  stopAudioPlayback,
  isExternalPlaybackActiveRef,
  externalPlaybackEndedAtRef,
  clientDevConfig,
  serverDevOverrides,
  showDiagnosticsHud,
}: UseLiveVoiceSessionOptions) {
  const [isStreamingLive, setIsStreamingLive] = useState(false);
  const [liveState, setLiveState] = useState<LiveStreamState>('idle');
  const [isLiveMuted, setIsLiveMuted] = useState(false);
  const [isAudioUnlockNeeded, setIsAudioUnlockNeeded] = useState(false);
  const [liveDiagnostics, setLiveDiagnostics] = useState<LiveDiagnosticsState>(
    INITIAL_LIVE_DIAGNOSTICS
  );
  const [activeSpeaker, setActiveSpeaker] = useState<ActiveMicTarget | null>(null);
  const [audioLevel, setAudioLevel] = useState(0);
  const [isVoiceDetected, setIsVoiceDetected] = useState(false);

  const { acquireWakeLock, releaseWakeLock } = useScreenWakeLock(isStreamingLive);

  const clientDevConfigRef = useRef<ClientDevConfig>(
    clientDevConfig ?? DEFAULT_CLIENT_DEV_CONFIG
  );
  clientDevConfigRef.current = clientDevConfig ?? DEFAULT_CLIENT_DEV_CONFIG;
  const serverDevOverridesRef = useRef<Partial<ServerDevConfig>>(
    serverDevOverrides ?? {}
  );
  serverDevOverridesRef.current = serverDevOverrides ?? {};
  const showDiagnosticsHudRef = useRef<boolean>(Boolean(showDiagnosticsHud));
  showDiagnosticsHudRef.current = Boolean(showDiagnosticsHud);

  // Single native-rate AudioContext avoids iOS/iPadOS dual-context suspension
  const wsRef = useRef<WebSocket | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const liveAudioCtxRef = useRef<AudioContext | null>(null);
  const liveOutputBusRef = useRef<SpeechOutputBus | null>(null);
  const liveOutputBaseGainRef = useRef<number>(1.1);
  const liveOutputDuckMultiplierRef = useRef<number>(1);
  const liveOutputDuckRampRef = useRef<{
    fromMultiplier: number;
    toMultiplier: number;
    startedAtSec: number;
    durationSec: number;
  }>({
    fromMultiplier: 1,
    toMultiplier: 1,
    startedAtSec: -1,
    durationSec: 0,
  });
  const mediaSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const liveFilterCleanupRef = useRef<(() => void) | null>(null);
  const liveFilterSetHighPassHzRef = useRef<((hz: number) => void) | null>(null);
  const micCaptureCleanupRef = useRef<(() => void) | null>(null);
  const captureModeRef = useRef<'worklet' | 'script-processor' | null>(null);
  const micPipelineActiveRef = useRef<boolean>(false);
  const micCaptureReadyRef = useRef<boolean>(false);
  const resamplerRef = useRef<StreamingFloat32Resampler | null>(null);
  const micPipelineGenRef = useRef<number>(0);
  const micFramesReceivedInTurnRef = useRef<number>(0);
  const nonZeroMicFramesInTurnRef = useRef<number>(0);
  const audioCtxSuspectRef = useRef<boolean>(false);
  const wasBackgroundedSinceCreateRef = useRef<boolean>(false);
  const wasBackgroundedDuringAutoRef = useRef<boolean>(false);
  const lastAutoResumeAtRef = useRef<number>(0);
  const isStreamingLiveRef = useRef<boolean>(false);
  const preferScriptProcessorRef = useRef<boolean>(false);
  const micLivenessTimerRef = useRef<number | null>(null);
  const speechProcessorRef = useRef<AudioSpeechProcessor>(
    new AudioSpeechProcessor()
  );
  const echoShieldRef = useRef<AdaptiveEchoShield>(new AdaptiveEchoShield());
  const speechGateRef = useRef<LiveSpeechGate>(new LiveSpeechGate());
  const isVoiceDetectedRef = useRef<boolean>(false);
  const lastUiLevelRef = useRef<number>(0);
  const lastUiLevelAtRef = useRef<number>(0);
  const lastSpeechEndedAtRef = useRef<number>(0);
  const wasSpeakingInTurnRef = useRef<boolean>(false);
  const nextStartTimeRef = useRef<number>(0);
  const firstLiveBurstStartAtRef = useRef<number>(0);
  const activeBurstGainRef = useRef<GainNode | null>(null);
  const fadingOutCleanupTimersRef = useRef<Set<number>>(new Set());
  const activeLiveSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const activeSourcesByTurnRef = useRef<Map<number, Set<AudioBufferSourceNode>>>(
    new Map()
  );
  const activePlaybackTurnIdRef = useRef<number | null>(null);
  const cancelledPlaybackTurnIdsRef = useRef<Set<number>>(new Set());
  const turnCompleteReceivedTurnIdsRef = useRef<Set<number>>(new Set());
  const playbackEndedSentTurnIdsRef = useRef<Set<number>>(new Set());
  const forcedHoldUntilRef = useRef<number>(0);
  const livePlaybackEndedAtRef = useRef<number>(0);
  const respondingTurnIdsRef = useRef<Set<number>>(new Set());
  const audioProducedTurnIdsRef = useRef<Set<number>>(new Set());
  const modelRespondingRef = useRef<boolean>(false);
  const modelRespondingAtRef = useRef<number>(0);
  const turnProducedAudioRef = useRef<boolean>(false);
  const turnBufferRef = useRef<LiveTurnBuffer>(new LiveTurnBuffer());
  const turnInputElapsedByIdRef = useRef<Map<number, number>>(new Map());
  const lastSpokenOutputTextRef = useRef<string>('');
  const suppressedTurnIdsRef = useRef<Set<number>>(new Set());
  const liveReadyRef = useRef<boolean>(false);
  const liveMutedRef = useRef<boolean>(false);
  const voiceOutputMutedRef = useRef<boolean>(false);
  const liveTurnModeRef = useRef<'auto' | 'manual'>('auto');
  const finishingTurnRef = useRef<boolean>(false);
  const drainingManualReleaseRef = useRef<boolean>(false);
  const isStartingMicRef = useRef<boolean>(false);
  const pendingFinishAfterReadyRef = useRef<boolean>(false);
  const finishTurnDoneRef = useRef<boolean>(false);
  const finishStartedAtRef = useRef<number>(0);
  const finishHasStreamedOutputRef = useRef<boolean>(false);
  const finishDrainTimerRef = useRef<number | null>(null);
  const finishSafetyTimerRef = useRef<number | null>(null);
  const connectTimeoutRef = useRef<number | null>(null);
  const playbackWatchdogRef = useRef<number | null>(null);
  const tailDrainTimerRef = useRef<number | null>(null);
  const liveSessionGenRef = useRef<number>(0);
  const sentAudioFramesInTurnRef = useRef<number>(0);
  const activityEndSentRef = useRef<boolean>(false);
  const detachFailedWsFnRef = useRef<(() => void) | null>(null);
  const onUpdateRef = useRef<((update: LiveStreamUpdate) => void) | null>(null);
  const preReadyQueueRef = useRef<PreReadyAudioFrame[]>([]);
  const preReadyQueueBytesRef = useRef<number>(0);
  const manualPreReadyBufferRef = useRef<BoundedManualPcmBuffer>(
    new BoundedManualPcmBuffer(MANUAL_PRE_READY_MAX_MS)
  );
  const deferredManualAudioRef = useRef<string[]>([]);
  const liveTurnAudioChunksRef = useRef<Map<number, string[]>>(new Map());
  const manualInputPcmBufferRef = useRef<BoundedManualPcmBuffer>(
    new BoundedManualPcmBuffer(MANUAL_RESCUE_MAX_MS)
  );
  const heartbeatRef = useRef<number | null>(null);
  const manualStopRef = useRef<boolean>(false);
  const sessionHandleRef = useRef<string | null>(null);
  const pendingGoAwayReconnectRef = useRef<boolean>(false);
  const reconnectTimerRef = useRef<number | null>(null);
  const readyStableTimerRef = useRef<number | null>(null);
  const gateClosedSinceRef = useRef<number>(0);
  const autoSessionStartedAtRef = useRef<number>(0);
  const autoLastConversationAtRef = useRef<number>(0);
  const reconnectAttemptsRef = useRef<number>(0);
  const liveToneRef = useRef<ToneRegister>('couple');
  const liveEnGenderRef = useRef<SpeakerGender>('male');
  const liveThGenderRef = useRef<SpeakerGender>('female');
  const echoSilenceCacheRef = useRef<Map<number, string>>(new Map());
  const healthMonitorRef = useRef<LiveSessionHealthMonitor>(
    new LiveSessionHealthMonitor()
  );
  const healthTickTimerRef = useRef<number | null>(null);
  const visibilityCleanupRef = useRef<(() => void) | null>(null);
  const audioUnlockCleanupRef = useRef<(() => void) | null>(null);
  const awaitingTapUnlockRef = useRef<boolean>(false);
  const autoPausedForUnlockRef = useRef<boolean>(false);
  const lastUnlockGestureAtRef = useRef<number>(0);
  const hiddenAtRef = useRef<number>(0);
  const micRecoveryGenRef = useRef<number>(0);
  const armTapUnlockFnRef = useRef<(() => void) | null>(null);
  const triggerTapUnlockFnRef = useRef<(() => void) | null>(null);
  const recoveringMicRef = useRef<boolean>(false);
  const reconnectingFlagRef = useRef<boolean>(false);
  const sessionModelRef = useRef<string>('');
  const sttRegionRef = useRef<'eu' | 'global' | null>(null);
  const sttBackendRef = useRef<string | null>(null);
  const lastPingSentAtRef = useRef<number>(0);
  const wsRttMsRef = useRef<number | null>(null);
  const latestFrameRmsRef = useRef<number>(0);
  const latestNoiseFloorRef = useRef<number>(0);
  const latestGateOpenRef = useRef<boolean>(false);
  const latestShieldReasonRef = useRef<string | null>(null);
  const turnInputLastAtByIdRef = useRef<Map<number, number>>(new Map());
  const turnFirstOutputRecordedRef = useRef<Set<number>>(new Set());
  const turnFirstAudioRecordedRef = useRef<Set<number>>(new Set());
  const clientTtftMsRef = useRef<number | null>(null);
  const clientTtfaMsRef = useRef<number | null>(null);
  const latestTurnTelemetryRef = useRef<LiveTurnTelemetry | null>(null);
  const pendingServerRestartKeysRef = useRef<string[]>([]);
  const trackDiagnosticsRef = useRef<AudioTrackDiagnostics | null>(null);
  const liveSimultaneousSpeechRef = useRef<boolean>(false);
  const sessionLiveModelRef = useRef<LiveModelId | null>(null);
  const runtimeEchoLeakUntilRef = useRef<number>(0);
  const runtimeEchoLeakTriggerCountRef = useRef<number>(0);
  const lastRuntimeEchoLeakTriggerAtRef = useRef<number>(0);
  const simultaneousEchoHoldUntilRef = useRef<number>(0);
  const runtimeEchoLeakRecoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isRuntimeEchoLeakActive = useCallback(
    (nowMs = Date.now()): boolean => nowMs < runtimeEchoLeakUntilRef.current,
    []
  );
  const isSimultaneousActive = useCallback((nowMs = Date.now()): boolean => {
    if (!liveSimultaneousSpeechRef.current) return false;
    if (liveTurnModeRef.current !== 'auto') return false;
    if (voiceOutputMutedRef.current) return false;
    if (!isSimultaneousSpeechCapableModel(sessionLiveModelRef.current)) {
      return false;
    }
    const diag = trackDiagnosticsRef.current;
    const outputIsolated = diag?.isBluetoothLabel === true;
    if (outputIsolated) return true;
    if (nowMs < simultaneousEchoHoldUntilRef.current) return false;
    return diag?.aecStatus !== 'off';
  }, []);
  const targetCaptureSampleRateRef = useRef<8000 | 16000>(16000);
  const wsInputSampleRateRef = useRef<8000 | 16000>(16000);
  const narrowbandDetectorRef = useRef<NarrowbandRollOffDetector>(
    new NarrowbandRollOffDetector()
  );
  const emittedTrackHealthCodesRef = useRef<Set<LiveHealthEventCode>>(new Set());
  const deviceChangeCleanupRef = useRef<(() => void) | null>(null);
  const liveSpeakerMemoryRef = useRef<SpeakerMemory | undefined>(undefined);
  const liveScenePresetRef = useRef<LiveScenePreset | undefined>(undefined);
  const liveSessionGlossaryRef = useRef<string | undefined>(undefined);
  const livePausePacingRef = useRef<LivePausePacing | undefined>(undefined);
  const memoryUpdatedMidSessionRef = useRef<boolean>(false);
  const gatheringSpeakerUpdatesRef = useRef<
    Map<string, GatheringSpeakerUpdateInput>
  >(new Map());
  const lastSentAmbientNoisyRef = useRef<boolean | null>(null);
  const lastSentAecActiveRef = useRef<boolean | null>(null);
  const lastSentOutputIsolatedRef = useRef<boolean | null>(null);
  const lastAmbientUpdateSentAtRef = useRef<number>(0);
  const recordedSpeakingRateTurnIdsRef = useRef<Set<number>>(new Set());
  const lastHealthEventRef = useRef<LiveHealthEvent | null>(null);
  const rtfSheddingUntilRef = useRef<number>(0);
  const queueBusyUntilRef = useRef<number>(0);
  const slowTranslationUntilRef = useRef<number>(0);
  const lastMicClippingEventAtRef = useRef<number>(0);
  const lastMicLowEventAtRef = useRef<number>(0);
  const lastDiagnosticsSyncAtRef = useRef<number>(0);
  const lastDiagnosticsRef = useRef<LiveDiagnosticsState>(
    INITIAL_LIVE_DIAGNOSTICS
  );
  const reconnectFnRef = useRef<
    ((gen: number, delayMs: number, force?: boolean, countAttempt?: boolean) => boolean) | null
  >(null);

  const isEffectiveFullDuplex = useCallback((): boolean => {
    const fullDuplex = isFullDuplexLiveSession(
      liveTurnModeRef.current,
      sessionModelRef.current,
      {
        aecStatus: trackDiagnosticsRef.current?.aecStatus,
        runtimeEchoLeak: isRuntimeEchoLeakActive(),
        duplexMode: clientDevConfigRef.current.duplexMode,
      }
    );
    return fullDuplex || isSimultaneousActive();
  }, [isRuntimeEchoLeakActive, isSimultaneousActive]);

  const getDuplexFallbackReason = useCallback((): string | null => {
    const mode = clientDevConfigRef.current.duplexMode;
    if (mode === 'half-duplex') return 'dev-override';
    if (mode === 'full-duplex') {
      return liveTurnModeRef.current === 'auto' ? null : 'manual';
    }
    if (liveTurnModeRef.current !== 'auto') return 'manual';
    if (isRuntimeEchoLeakActive() && !isSimultaneousActive()) return 'echo-leak';
    if (trackDiagnosticsRef.current?.aecStatus === 'off') return 'aec-off';
    if (
      sessionModelRef.current &&
      !sessionModelRef.current.startsWith('soniox-')
    ) {
      return 'non-soniox';
    }
    return null;
  }, [isRuntimeEchoLeakActive, isSimultaneousActive]);

  const resolveEffectiveOutputBusConfig = useCallback(() => {
    const devCfg = clientDevConfigRef.current;
    const gainOverride =
      devCfg.outputBusGain !== DEFAULT_CLIENT_DEV_CONFIG.outputBusGain
        ? devCfg.outputBusGain
        : undefined;
    return resolveLiveOutputBusConfig(isEffectiveFullDuplex(), {
      ...(gainOverride !== undefined ? { gain: gainOverride } : {}),
      onsetRampSec: devCfg.ttsOnsetRampMs / 1000,
    });
  }, [isEffectiveFullDuplex]);

  // Smoothly glide the live output bus gain between full volume (1.0x) and the
  // simultaneous-speech ducking multiplier (~60 ms attack / ~280 ms release).
  const scheduleLiveOutputDuck = useCallback(
    (targetMultiplier: number, force = false) => {
      const clamped = Number.isFinite(targetMultiplier)
        ? Math.max(0.35, Math.min(1, targetMultiplier))
        : 0.62;
      const previous = liveOutputDuckMultiplierRef.current;
      if (!force && Math.abs(clamped - previous) < 1e-4) return;
      const bus = liveOutputBusRef.current;
      if (!bus) {
        liveOutputDuckMultiplierRef.current = clamped;
        liveOutputDuckRampRef.current = {
          fromMultiplier: clamped,
          toMultiplier: clamped,
          startedAtSec: -1,
          durationSec: 0,
        };
        return;
      }
      const ctx = liveAudioCtxRef.current;
      if (!ctx || ctx.state === 'closed') return;
      const nowSec = ctx.currentTime;
      const rampState = liveOutputDuckRampRef.current;
      let currentMultiplier = previous;
      if (rampState.durationSec > 0 && rampState.startedAtSec >= 0) {
        const progress = Math.min(
          1,
          Math.max(
            0,
            (nowSec - rampState.startedAtSec) / rampState.durationSec
          )
        );
        currentMultiplier =
          rampState.fromMultiplier +
          (rampState.toMultiplier - rampState.fromMultiplier) * progress;
      }
      const baseGain = liveOutputBaseGainRef.current;
      const currentGain = baseGain * currentMultiplier;
      const targetGain = baseGain * clamped;
      const rampSec = clamped < 1 ? 0.06 : 0.28;
      const param = bus.input.gain;
      try {
        if (typeof param.cancelScheduledValues === 'function') {
          param.cancelScheduledValues(nowSec);
        }
        if (typeof param.setValueAtTime === 'function') {
          param.setValueAtTime(currentGain, nowSec);
        }
        if (typeof param.linearRampToValueAtTime === 'function') {
          param.linearRampToValueAtTime(targetGain, nowSec + rampSec);
        } else {
          param.value = targetGain;
        }
      } catch {
        try {
          param.value = targetGain;
        } catch {
          // Ignore automation errors on closing AudioContext
        }
      }
      liveOutputDuckMultiplierRef.current = clamped;
      liveOutputDuckRampRef.current = {
        fromMultiplier: currentMultiplier,
        toMultiplier: clamped,
        startedAtSec: nowSec,
        durationSec: rampSec,
      };
    },
    []
  );

  const resetLiveOutputDuck = useCallback(() => {
    liveOutputDuckMultiplierRef.current = 1;
    liveOutputDuckRampRef.current = {
      fromMultiplier: 1,
      toMultiplier: 1,
      startedAtSec: -1,
      durationSec: 0,
    };
    const bus = liveOutputBusRef.current;
    if (!bus) return;
    try {
      const ctx = liveAudioCtxRef.current;
      const param = bus.input.gain;
      if (
        ctx &&
        typeof param.cancelScheduledValues === 'function' &&
        ctx.state !== 'closed'
      ) {
        param.cancelScheduledValues(ctx.currentTime);
      }
      bus.setGain(liveOutputBaseGainRef.current);
    } catch {
      // Ignore reset errors on closing AudioContext
    }
  }, []);

  const syncLiveOutputBusConfig = useCallback(() => {
    const bus = liveOutputBusRef.current;
    if (!bus) return;
    const busConfig = resolveEffectiveOutputBusConfig();
    liveOutputBaseGainRef.current = busConfig.gain;
    const targetMul = liveOutputDuckMultiplierRef.current;
    bus.configure({
      gain: busConfig.gain * targetMul,
      limiterThresholdDb: busConfig.limiterThresholdDb,
      limiterRatio: busConfig.limiterRatio,
    });
    liveOutputDuckRampRef.current = {
      fromMultiplier: targetMul,
      toMultiplier: targetMul,
      startedAtSec: -1,
      durationSec: 0,
    };
  }, [resolveEffectiveOutputBusConfig]);

  const createConfiguredOutputBus = useCallback(
    (ctx: AudioContext): SpeechOutputBus => {
      const busConfig = resolveEffectiveOutputBusConfig();
      liveOutputBaseGainRef.current = busConfig.gain;
      liveOutputDuckMultiplierRef.current = 1;
      liveOutputDuckRampRef.current = {
        fromMultiplier: 1,
        toMultiplier: 1,
        startedAtSec: -1,
        durationSec: 0,
      };
      return createSpeechOutputBus(ctx, busConfig.gain, {
        thresholdDb: busConfig.limiterThresholdDb,
        ratio: busConfig.limiterRatio,
      });
    },
    [resolveEffectiveOutputBusConfig]
  );

  const syncDiagnosticsState = useCallback(
    (force = false, nowMs = Date.now()) => {
      const throttleMs = showDiagnosticsHudRef.current
        ? DIAGNOSTICS_HUD_THROTTLE_MS
        : DIAGNOSTICS_THROTTLE_MS;
      if (!force && nowMs - lastDiagnosticsSyncAtRef.current < throttleMs) {
        return;
      }

      const telemetry = healthMonitorRef.current.getTelemetrySnapshot(nowMs);
      if (
        telemetry.micClipping &&
        nowMs - lastMicClippingEventAtRef.current >= LOCAL_MIC_HEALTH_COOLDOWN_MS
      ) {
        lastMicClippingEventAtRef.current = nowMs;
        const clippingEvent: LiveHealthEvent = {
          code: 'mic_clipping',
          severity: 'warn',
          message: 'Microphone input is clipping. Try moving slightly back.',
          atMs: nowMs,
        };
        lastHealthEventRef.current = clippingEvent;
        onUpdateRef.current?.({ healthEvent: clippingEvent });
      } else if (
        telemetry.micLowWarning &&
        nowMs - lastMicLowEventAtRef.current >= LOCAL_MIC_HEALTH_COOLDOWN_MS
      ) {
        lastMicLowEventAtRef.current = nowMs;
        const lowMicEvent: LiveHealthEvent = {
          code: 'mic_low',
          severity: 'info',
          message: 'Microphone level is very low. Try speaking a bit closer.',
          atMs: nowMs,
        };
        lastHealthEventRef.current = lowMicEvent;
        onUpdateRef.current?.({ healthEvent: lowMicEvent });
      }

      const recoveryState: LiveDiagnosticsState['recoveryState'] =
        awaitingTapUnlockRef.current || autoPausedForUnlockRef.current
          ? 'tap-to-unlock'
          : recoveringMicRef.current
          ? 'recovering-mic'
          : queueBusyUntilRef.current > nowMs
          ? 'queue-busy'
          : slowTranslationUntilRef.current > nowMs
          ? 'slow-translation'
          : 'none';

      const includeHudFrameMetrics = showDiagnosticsHudRef.current;
      const next: LiveDiagnosticsState = {
        track: trackDiagnosticsRef.current,
        snrDb:
          telemetry.snrDb !== null ? Math.round(telemetry.snrDb * 10) / 10 : null,
        clippingRatio: Math.round(telemetry.clippingRatio * 10000) / 10000,
        micLowWarning: telemetry.micLowWarning,
        speakingRateWpm:
          telemetry.speakingRateWpm !== null
            ? Math.round(telemetry.speakingRateWpm)
            : null,
        speakingFastWarning: telemetry.speakingFastAdvisory,
        playbackUnderrunCount: telemetry.playbackUnderrunCount,
        rtfShedding: rtfSheddingUntilRef.current > nowMs,
        recoveryState,
        lastHealthEvent: lastHealthEventRef.current,
        sessionModel: sessionModelRef.current || null,
        sttBackend: sttBackendRef.current,
        sttRegion: sttRegionRef.current,
        isFullDuplex: isEffectiveFullDuplex(),
        simultaneousActive: isSimultaneousActive(nowMs),
        duplexFallbackReason: getDuplexFallbackReason(),
        wsRttMs: wsRttMsRef.current,
        ...(includeHudFrameMetrics
          ? {
              frameRms: Math.round(latestFrameRmsRef.current * 10000) / 10000,
              noiseFloor:
                Math.round(latestNoiseFloorRef.current * 10000) / 10000,
              gateOpen: latestGateOpenRef.current,
              shieldReason: latestShieldReasonRef.current,
            }
          : {}),
        captureMode: captureModeRef.current,
        activeSources: activeLiveSourcesRef.current.size,
        playbackUnderrunGapMs: telemetry.playbackUnderrunGapMs,
        reconnectAttempts: reconnectAttemptsRef.current,
        clientTtftMs: clientTtftMsRef.current,
        clientTtfaMs: clientTtfaMsRef.current,
        latestTurnTelemetry: latestTurnTelemetryRef.current,
        pendingServerRestartKeys: pendingServerRestartKeysRef.current,
      };

      lastDiagnosticsSyncAtRef.current = nowMs;
      if (!areDiagnosticsEqual(lastDiagnosticsRef.current, next)) {
        lastDiagnosticsRef.current = next;
        setLiveDiagnostics(next);
      }
    },
    [getDuplexFallbackReason, isEffectiveFullDuplex, isSimultaneousActive]
  );

  // Hot-apply client developer overrides live without ever tearing down the active session
  useEffect(() => {
    const cfg = clientDevConfigRef.current;
    speechGateRef.current.updateConfig(buildSpeechGateConfigFromDev(cfg));
    echoShieldRef.current.updateConfig({
      decayMinMs: cfg.echoDecayMinMs,
      decayMaxMs: cfg.echoDecayMaxMs,
    });
    healthMonitorRef.current.updateConfig({
      micStallTimeoutMs: cfg.micStallTimeoutMs,
      inputHangTimeoutMs: cfg.inputHangTimeoutMs,
    });
    liveFilterSetHighPassHzRef.current?.(cfg.highPassCutoffHz);
    syncLiveOutputBusConfig();
    if (isStreamingLiveRef.current) {
      syncDiagnosticsState(true);
    }
  }, [clientDevConfig, syncDiagnosticsState, syncLiveOutputBusConfig]);

  // Immediately refresh diagnostics when the HUD visibility toggles on
  useEffect(() => {
    if (showDiagnosticsHud && isStreamingLiveRef.current) {
      syncDiagnosticsState(true);
    }
  }, [showDiagnosticsHud, syncDiagnosticsState]);

  const emitHealthEvent = useCallback(
    (event: LiveHealthEvent, nowMs = Date.now()) => {
      const stamped: LiveHealthEvent =
        event.atMs !== undefined ? event : { ...event, atMs: nowMs };
      lastHealthEventRef.current = stamped;
      onUpdateRef.current?.({ healthEvent: stamped });
      syncDiagnosticsState(true, nowMs);
    },
    [syncDiagnosticsState]
  );

  const maybeSendAmbientUpdate = useCallback(
    (nowMs = Date.now(), force = false) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN || !liveReadyRef.current) {
        return;
      }
      const currentNoisy = speechProcessorRef.current.isNoisyEnvironment();
      const aecStatus = trackDiagnosticsRef.current?.aecStatus;
      const currentAecActive =
        aecStatus === 'on'
          ? true
          : aecStatus === 'off'
          ? false
          : undefined;
      // Bluetooth/headset microphone labels on the web indicate an isolated headphone
      // output route whose speaker audio cannot acoustically bleed back into the mic.
      const currentOutputIsolated =
        trackDiagnosticsRef.current?.isBluetoothLabel === true;
      const noisyChanged =
        lastSentAmbientNoisyRef.current !== null &&
        currentNoisy !== lastSentAmbientNoisyRef.current;
      const aecChanged =
        currentAecActive !== undefined &&
        currentAecActive !== lastSentAecActiveRef.current;
      const outputIsolatedChanged =
        currentOutputIsolated !== lastSentOutputIsolatedRef.current;
      if (!noisyChanged && !aecChanged && !outputIsolatedChanged) {
        return;
      }
      if (
        !force &&
        !aecChanged &&
        !outputIsolatedChanged &&
        nowMs - lastAmbientUpdateSentAtRef.current < AMBIENT_UPDATE_THROTTLE_MS
      ) {
        return;
      }
      const payload: {
        type: 'ambientUpdate';
        ambientNoisy?: boolean;
        aecActive?: boolean;
        outputIsolated?: boolean;
      } = { type: 'ambientUpdate' };
      if (noisyChanged || lastSentAmbientNoisyRef.current === null) {
        payload.ambientNoisy = currentNoisy;
        lastSentAmbientNoisyRef.current = currentNoisy;
      }
      if (aecChanged && currentAecActive !== undefined) {
        payload.aecActive = currentAecActive;
        lastSentAecActiveRef.current = currentAecActive;
      }
      if (outputIsolatedChanged) {
        payload.outputIsolated = currentOutputIsolated;
        lastSentOutputIsolatedRef.current = currentOutputIsolated;
      }
      if (
        payload.ambientNoisy !== undefined ||
        payload.aecActive !== undefined ||
        payload.outputIsolated !== undefined
      ) {
        lastAmbientUpdateSentAtRef.current = nowMs;
        safeWsSend(ws, JSON.stringify(payload));
      }
    },
    []
  );

  const flushPendingResamplerSamples = useCallback(
    (
      pendingResampler: StreamingFloat32Resampler | null,
      sendImmediately: boolean
    ) => {
      if (!pendingResampler) return;
      const tail = pendingResampler.flush();
      if (!tail.length) return;
      const { base64 } = float32ToInt16Base64WithMetrics(tail);
      if (!base64) return;
      const targetRate = targetCaptureSampleRateRef.current;
      const tailDurationMs = computePcm16FrameDurationMs(tail.length, targetRate);
      if (liveTurnModeRef.current === 'manual') {
        manualInputPcmBufferRef.current.push(base64, tailDurationMs);
      }
      const activeWs = wsRef.current;
      if (
        sendImmediately &&
        liveReadyRef.current &&
        activeWs &&
        activeWs.readyState === WebSocket.OPEN
      ) {
        if (sendLiveAudioFrame(activeWs, base64)) {
          sentAudioFramesInTurnRef.current += 1;
        }
      } else if (liveTurnModeRef.current === 'manual') {
        manualPreReadyBufferRef.current.push(base64, tailDurationMs);
      }
    },
    []
  );

  const clearPendingFadeTimers = useCallback(() => {
    for (const timerId of fadingOutCleanupTimersRef.current) {
      window.clearTimeout(timerId);
    }
    fadingOutCleanupTimersRef.current.clear();
  }, []);

  const updateVoiceDetectedState = useCallback((detected: boolean) => {
    if (isVoiceDetectedRef.current !== detected) {
      isVoiceDetectedRef.current = detected;
      setIsVoiceDetected(detected);
    }
  }, []);

  const stopAllLiveOutputAudio = useCallback((holdMs = 220, fadeOut = false) => {
    const sourcesToStop = Array.from(activeLiveSourcesRef.current);
    const activeCtx = liveAudioCtxRef.current;
    const burstGain = activeBurstGainRef.current;
    activeBurstGainRef.current = null;
    firstLiveBurstStartAtRef.current = 0;

    const fadeOutSec =
      Math.max(0, clientDevConfigRef.current.bargeInFadeOutMs) / 1000;
    if (
      fadeOut &&
      fadeOutSec > 0 &&
      burstGain &&
      activeCtx &&
      activeCtx.state === 'running' &&
      sourcesToStop.length > 0
    ) {
      const nowSec = activeCtx.currentTime;
      const fadeEnd = nowSec + fadeOutSec;
      try {
        burstGain.gain.cancelScheduledValues(nowSec);
        burstGain.gain.setValueAtTime(
          Math.max(0.0001, burstGain.gain.value),
          nowSec
        );
        burstGain.gain.linearRampToValueAtTime(0.0001, fadeEnd);
      } catch {
        // Ignore automation error on closing context
      }
      for (const src of sourcesToStop) {
        try {
          src.onended = null;
          src.stop(fadeEnd + 0.005);
        } catch {
          try {
            src.stop();
            src.disconnect();
          } catch {
            // Ignore already ended nodes
          }
        }
      }
      const cleanupTimer = window.setTimeout(() => {
        fadingOutCleanupTimersRef.current.delete(cleanupTimer);
        for (const src of sourcesToStop) {
          try {
            src.disconnect();
          } catch {
            // Ignore disconnect errors
          }
        }
        try {
          burstGain.disconnect();
        } catch {
          // Ignore disconnect errors
        }
      }, Math.ceil((fadeOutSec + 0.02) * 1000));
      fadingOutCleanupTimersRef.current.add(cleanupTimer);
    } else {
      for (const src of sourcesToStop) {
        try {
          src.onended = null;
          src.stop();
          src.disconnect();
        } catch {
          // Ignore already ended nodes
        }
      }
      if (burstGain) {
        try {
          burstGain.disconnect();
        } catch {
          // Ignore disconnect errors
        }
      }
    }

    activeLiveSourcesRef.current.clear();
    activeSourcesByTurnRef.current.clear();
    activePlaybackTurnIdRef.current = null;
    healthMonitorRef.current.onPlaybackCleared();
    nextStartTimeRef.current = activeCtx?.currentTime ?? 0;
    respondingTurnIdsRef.current.clear();
    audioProducedTurnIdsRef.current.clear();
    modelRespondingRef.current = false;
    turnProducedAudioRef.current = false;
    livePlaybackEndedAtRef.current = 0;
    forcedHoldUntilRef.current =
      holdMs > 0 ? Math.max(forcedHoldUntilRef.current, Date.now() + holdMs) : 0;
  }, []);

  const disconnectMicCaptureNodesOnly = useCallback(() => {
    micPipelineActiveRef.current = false;
    micCaptureReadyRef.current = false;
    resamplerRef.current = null;
    speechGateRef.current.reset();
    micPipelineGenRef.current += 1;
    if (micLivenessTimerRef.current !== null) {
      window.clearTimeout(micLivenessTimerRef.current);
      micLivenessTimerRef.current = null;
    }
    if (micCaptureCleanupRef.current) {
      micCaptureCleanupRef.current();
      micCaptureCleanupRef.current = null;
    }
    captureModeRef.current = null;
    liveFilterSetHighPassHzRef.current = null;
    if (liveFilterCleanupRef.current) {
      liveFilterCleanupRef.current();
      liveFilterCleanupRef.current = null;
    }
    if (mediaSourceRef.current) {
      try {
        mediaSourceRef.current.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      mediaSourceRef.current = null;
    }
  }, []);

  const stopLiveMicCaptureOnly = useCallback(
    (preservePreReadyQueue = false) => {
      disconnectMicCaptureNodesOnly();
      streamRef.current?.getTracks().forEach((t) => {
        t.onended = null;
        t.onunmute = null;
        t.stop();
      });
      streamRef.current = null;
      if (!preservePreReadyQueue) {
        preReadyQueueRef.current = [];
        preReadyQueueBytesRef.current = 0;
        manualPreReadyBufferRef.current.clear();
      }
      setAudioLevel(0);
      updateVoiceDetectedState(false);
    },
    [disconnectMicCaptureNodesOnly, updateVoiceDetectedState]
  );

  const closeLiveAudioContextNow = useCallback(() => {
    resetLiveOutputDuck();
    clearPendingFadeTimers();
    if (activeBurstGainRef.current) {
      try {
        activeBurstGainRef.current.disconnect();
      } catch {
        // Ignore disconnect error
      }
      activeBurstGainRef.current = null;
    }
    firstLiveBurstStartAtRef.current = 0;
    if (liveOutputBusRef.current) {
      liveOutputBusRef.current.disconnect();
      liveOutputBusRef.current = null;
    }
    const staleCtx = liveAudioCtxRef.current;
    liveAudioCtxRef.current = null;
    if (staleCtx) {
      staleCtx.onstatechange = null;
      if (staleCtx.state !== 'closed') {
        staleCtx.close().catch(() => {});
      }
    }
    preferScriptProcessorRef.current = false;
  }, [clearPendingFadeTimers, resetLiveOutputDuck]);

  const stopLiveStream = useCallback(() => {
    const hadActiveManualTurn =
      isStreamingLiveRef.current && liveTurnModeRef.current === 'manual';
    if (
      hadActiveManualTurn &&
      shouldMarkAudioContextSuspectOnTurnEnd({
        turnMode: 'manual',
        framesReceived: micFramesReceivedInTurnRef.current,
        nonZeroFrames: nonZeroMicFramesInTurnRef.current,
      })
    ) {
      audioCtxSuspectRef.current = true;
    }
    isStreamingLiveRef.current = false;
    wasBackgroundedDuringAutoRef.current = false;
    manualStopRef.current = true;
    liveSessionGenRef.current += 1;
    if (heartbeatRef.current !== null) {
      window.clearInterval(heartbeatRef.current);
      heartbeatRef.current = null;
    }
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (readyStableTimerRef.current !== null) {
      window.clearTimeout(readyStableTimerRef.current);
      readyStableTimerRef.current = null;
    }
    gateClosedSinceRef.current = 0;
    if (finishDrainTimerRef.current !== null) {
      window.clearTimeout(finishDrainTimerRef.current);
      finishDrainTimerRef.current = null;
    }
    if (finishSafetyTimerRef.current !== null) {
      window.clearTimeout(finishSafetyTimerRef.current);
      finishSafetyTimerRef.current = null;
    }
    if (connectTimeoutRef.current !== null) {
      window.clearTimeout(connectTimeoutRef.current);
      connectTimeoutRef.current = null;
    }
    if (playbackWatchdogRef.current !== null) {
      window.clearTimeout(playbackWatchdogRef.current);
      playbackWatchdogRef.current = null;
    }
    if (tailDrainTimerRef.current !== null) {
      window.clearTimeout(tailDrainTimerRef.current);
      tailDrainTimerRef.current = null;
    }
    if (healthTickTimerRef.current !== null) {
      window.clearInterval(healthTickTimerRef.current);
      healthTickTimerRef.current = null;
    }
    if (visibilityCleanupRef.current) {
      visibilityCleanupRef.current();
      visibilityCleanupRef.current = null;
    }
    if (audioUnlockCleanupRef.current) {
      audioUnlockCleanupRef.current();
      audioUnlockCleanupRef.current = null;
    }
    if (deviceChangeCleanupRef.current) {
      deviceChangeCleanupRef.current();
      deviceChangeCleanupRef.current = null;
    }
    clearPendingFadeTimers();
    awaitingTapUnlockRef.current = false;
    autoPausedForUnlockRef.current = false;
    setIsAudioUnlockNeeded(false);
    lastUnlockGestureAtRef.current = 0;
    hiddenAtRef.current = 0;
    micRecoveryGenRef.current += 1;
    armTapUnlockFnRef.current = null;
    triggerTapUnlockFnRef.current = null;
    stopAllLiveOutputAudio(0);
    resetLiveOutputDuck();
    stopLiveMicCaptureOnly(false);
    // Keep the shared AudioContext & output bus warm across turns to avoid exhausting
    // iOS/iPadOS/mobile AudioContext & AudioWorklet hardware slots (closed on unmount).
    if (liveAudioCtxRef.current) {
      liveAudioCtxRef.current.onstatechange = null;
    }
    if (wsRef.current) {
      wsRef.current.onopen = null;
      wsRef.current.onclose = null;
      wsRef.current.onerror = null;
      wsRef.current.onmessage = null;
      wsRef.current.close();
      wsRef.current = null;
    }
    liveReadyRef.current = false;
    liveMutedRef.current = false;
    finishingTurnRef.current = false;
    drainingManualReleaseRef.current = false;
    isStartingMicRef.current = false;
    micCaptureReadyRef.current = false;
    resamplerRef.current = null;
    pendingFinishAfterReadyRef.current = false;
    finishTurnDoneRef.current = false;
    finishStartedAtRef.current = 0;
    finishHasStreamedOutputRef.current = false;
    sentAudioFramesInTurnRef.current = 0;
    activityEndSentRef.current = false;
    detachFailedWsFnRef.current = null;
    manualInputPcmBufferRef.current.clear();
    manualPreReadyBufferRef.current.clear();
    sessionHandleRef.current = null;
    pendingGoAwayReconnectRef.current = false;
    reconnectAttemptsRef.current = 0;
    reconnectFnRef.current = null;
    recoveringMicRef.current = false;
    reconnectingFlagRef.current = false;
    sessionModelRef.current = '';
    sttRegionRef.current = null;
    sttBackendRef.current = null;
    lastPingSentAtRef.current = 0;
    wsRttMsRef.current = null;
    latestFrameRmsRef.current = 0;
    latestNoiseFloorRef.current = 0;
    latestGateOpenRef.current = false;
    latestShieldReasonRef.current = null;
    captureModeRef.current = null;
    turnInputLastAtByIdRef.current.clear();
    turnFirstOutputRecordedRef.current.clear();
    turnFirstAudioRecordedRef.current.clear();
    clientTtftMsRef.current = null;
    clientTtfaMsRef.current = null;
    latestTurnTelemetryRef.current = null;
    pendingServerRestartKeysRef.current = [];
    trackDiagnosticsRef.current = null;
    runtimeEchoLeakUntilRef.current = 0;
    runtimeEchoLeakTriggerCountRef.current = 0;
    simultaneousEchoHoldUntilRef.current = 0;
    lastRuntimeEchoLeakTriggerAtRef.current = 0;
    if (runtimeEchoLeakRecoveryTimerRef.current !== null) {
      clearTimeout(runtimeEchoLeakRecoveryTimerRef.current);
      runtimeEchoLeakRecoveryTimerRef.current = null;
    }
    targetCaptureSampleRateRef.current = 16000;
    wsInputSampleRateRef.current = 16000;
    narrowbandDetectorRef.current.reset();
    emittedTrackHealthCodesRef.current.clear();
    liveSpeakerMemoryRef.current = undefined;
    liveScenePresetRef.current = undefined;
    liveSessionGlossaryRef.current = undefined;
    livePausePacingRef.current = undefined;
    liveSimultaneousSpeechRef.current = false;
    sessionLiveModelRef.current = null;
    memoryUpdatedMidSessionRef.current = false;
    gatheringSpeakerUpdatesRef.current.clear();
    lastSentAmbientNoisyRef.current = null;
    lastSentAecActiveRef.current = null;
    lastSentOutputIsolatedRef.current = null;
    lastAmbientUpdateSentAtRef.current = 0;
    recordedSpeakingRateTurnIdsRef.current.clear();
    lastHealthEventRef.current = null;
    rtfSheddingUntilRef.current = 0;
    queueBusyUntilRef.current = 0;
    slowTranslationUntilRef.current = 0;
    lastMicClippingEventAtRef.current = 0;
    lastMicLowEventAtRef.current = 0;
    lastDiagnosticsSyncAtRef.current = 0;
    lastDiagnosticsRef.current = INITIAL_LIVE_DIAGNOSTICS;
    setLiveDiagnostics(INITIAL_LIVE_DIAGNOSTICS);
    healthMonitorRef.current.resetAll(0);
    onUpdateRef.current = null;
    deferredManualAudioRef.current = [];
    liveTurnAudioChunksRef.current.clear();
    speechProcessorRef.current.reset(lastNoiseFloorRef.current);
    echoShieldRef.current.reset();
    speechGateRef.current.reset();
    nextStartTimeRef.current = 0;
    firstLiveBurstStartAtRef.current = 0;
    forcedHoldUntilRef.current = 0;
    livePlaybackEndedAtRef.current = 0;
    lastSpeechEndedAtRef.current = 0;
    wasSpeakingInTurnRef.current = false;
    respondingTurnIdsRef.current.clear();
    audioProducedTurnIdsRef.current.clear();
    modelRespondingRef.current = false;
    modelRespondingAtRef.current = 0;
    turnProducedAudioRef.current = false;
    turnBufferRef.current.clear();
    turnInputElapsedByIdRef.current.clear();
    lastSpokenOutputTextRef.current = '';
    suppressedTurnIdsRef.current.clear();
    cancelledPlaybackTurnIdsRef.current.clear();
    turnCompleteReceivedTurnIdsRef.current.clear();
    playbackEndedSentTurnIdsRef.current.clear();
    activePlaybackTurnIdRef.current = null;
    releaseWakeLock();
    setIsStreamingLive(false);
    setIsLiveMuted(false);
    setLiveState('idle');
    setActiveSpeaker(null);
    updateVoiceDetectedState(false);
  }, [
    clearPendingFadeTimers,
    lastNoiseFloorRef,
    releaseWakeLock,
    resetLiveOutputDuck,
    stopAllLiveOutputAudio,
    stopLiveMicCaptureOnly,
    updateVoiceDetectedState,
  ]);

  const armPlaybackWatchdog = useCallback(
    (myGen: number) => {
      if (liveSessionGenRef.current !== myGen) return;
      const ctx = liveAudioCtxRef.current;
      const remainingSec = ctx
        ? Math.max(0, nextStartTimeRef.current - ctx.currentTime)
        : 0;
      const watchdogMs = computeLivePlaybackWatchdogMs(remainingSec);
      if (playbackWatchdogRef.current !== null) {
        window.clearTimeout(playbackWatchdogRef.current);
      }
      playbackWatchdogRef.current = window.setTimeout(() => {
        playbackWatchdogRef.current = null;
        if (liveSessionGenRef.current !== myGen) return;
        const activeCtx = liveAudioCtxRef.current;
        const stillRemainingSec =
          activeCtx && activeCtx.state === 'running'
            ? nextStartTimeRef.current - activeCtx.currentTime
            : 0;
        if (activeLiveSourcesRef.current.size > 0 && stillRemainingSec > 0.25) {
          armPlaybackWatchdog(myGen);
          return;
        }
        stopLiveStream();
      }, watchdogMs);
    },
    [stopLiveStream]
  );

  const scheduleLivePcmChunk = useCallback(
    (base64Audio: string, turnId?: number) => {
      if (voiceOutputMutedRef.current) return;
      const ctx = liveAudioCtxRef.current;
      if (!ctx || ctx.state === 'closed') {
        if (
          liveTurnModeRef.current === 'auto' &&
          !awaitingTapUnlockRef.current
        ) {
          armTapUnlockFnRef.current?.();
        }
        return;
      }
      if (tailDrainTimerRef.current !== null) {
        window.clearTimeout(tailDrainTimerRef.current);
        tailDrainTimerRef.current = null;
      }
      if (shouldResumeAudioContextState(ctx.state)) {
        const resumeGen = liveSessionGenRef.current;
        void resumeAudioContextBounded(ctx, 400).then((resumed) => {
          if (
            !resumed &&
            liveSessionGenRef.current === resumeGen &&
            liveTurnModeRef.current === 'auto' &&
            liveAudioCtxRef.current === ctx &&
            ctx.state !== 'running' &&
            !awaitingTapUnlockRef.current
          ) {
            armTapUnlockFnRef.current?.();
          }
        });
      }
      // Never schedule against a suspended/frozen AudioContext clock or unboundedly ahead
      // of real time; dropping stale chunks keeps the live translation audio current.
      if (ctx.state !== 'running') return;
      if (
        activeLiveSourcesRef.current.size > 0 &&
        nextStartTimeRef.current - ctx.currentTime >=
          MAX_LIVE_PLAYBACK_BACKLOG_SEC
      ) {
        return;
      }

      const floats = pcmBase64ToFloat32(base64Audio);
      if (!floats.length) return;

      // Configurable first-burst jitter cushion; schedule follow-up chunks contiguously whenever
      // queued audio remains ahead (>15ms), applying underrun re-cushion only on true underrun.
      const isFirstInBurst = activeLiveSourcesRef.current.size === 0;
      const nowSec = ctx.currentTime;
      const busConfig = resolveEffectiveOutputBusConfig();
      const firstBurstCushionSec = Math.max(
        0.01,
        clientDevConfigRef.current.playbackFirstBurstCushionMs / 1000
      );
      const underrunCushionSec = Math.max(
        0.01,
        clientDevConfigRef.current.playbackUnderrunCushionMs / 1000
      );
      const isUnderrun =
        !isFirstInBurst && nextStartTimeRef.current <= nowSec + 0.015;
      const startAt = isFirstInBurst
        ? nowSec + firstBurstCushionSec
        : !isUnderrun
        ? nextStartTimeRef.current
        : nowSec + underrunCushionSec;

      if (isUnderrun) {
        const gapMs = Math.max(
          1,
          Math.round((startAt - nextStartTimeRef.current) * 1000)
        );
        const underrunNow = Date.now();
        healthMonitorRef.current.recordPlaybackUnderrun(gapMs, underrunNow);
        syncDiagnosticsState(true, underrunNow);
      }

      let buffer: AudioBuffer;
      let src: AudioBufferSourceNode;
      try {
        // Create 24kHz AudioBuffer on native-rate AudioContext (Web Audio resamples natively)
        buffer = ctx.createBuffer(1, floats.length, 24000);
        buffer.getChannelData(0).set(floats);

        src = ctx.createBufferSource();
        src.buffer = buffer;

        if (isFirstInBurst) {
          firstLiveBurstStartAtRef.current = startAt;
          if (activeBurstGainRef.current) {
            try {
              activeBurstGainRef.current.disconnect();
            } catch {
              // Ignore disconnect error
            }
            activeBurstGainRef.current = null;
          }
          const burstGain = ctx.createGain();
          const targetBusGain = liveOutputBusRef.current
            ? Math.max(0.01, busConfig.gain)
            : 1;
          const startNormalizedGain = Math.min(
            1,
            Math.max(0.01, busConfig.onsetStartGain / targetBusGain)
          );
          const endNormalizedGain = liveOutputBusRef.current ? 1 : busConfig.gain;
          // Linear onset volume ramp (TTS_ONSET_START_GAIN -> target gain) anchored at
          // startAt so hardware AEC adaptive filters converge cleanly before peak speaker volume.
          if (busConfig.onsetRampSec <= 0) {
            burstGain.gain.value = endNormalizedGain;
            burstGain.gain.setValueAtTime(endNormalizedGain, startAt);
          } else {
            burstGain.gain.value = startNormalizedGain;
            burstGain.gain.setValueAtTime(startNormalizedGain, startAt);
            burstGain.gain.linearRampToValueAtTime(
              endNormalizedGain,
              startAt + busConfig.onsetRampSec
            );
          }
          burstGain.connect(
            liveOutputBusRef.current ? liveOutputBusRef.current.input : ctx.destination
          );
          activeBurstGainRef.current = burstGain;
        }

        const destinationNode: AudioNode =
          activeBurstGainRef.current ??
          (liveOutputBusRef.current ? liveOutputBusRef.current.input : ctx.destination);
        src.connect(destinationNode);
      } catch {
        if (isFirstInBurst) {
          firstLiveBurstStartAtRef.current = 0;
          if (activeBurstGainRef.current) {
            try {
              activeBurstGainRef.current.disconnect();
            } catch {
              // Ignore disconnect error
            }
            activeBurstGainRef.current = null;
          }
        }
        // Ignore if AudioContext transitioned to closed concurrently
        return;
      }

      const normalizedTurnId =
        typeof turnId === 'number' && Number.isFinite(turnId) && turnId > 0
          ? Math.floor(turnId)
          : undefined;
      const isNewPlaybackTurn =
        normalizedTurnId !== undefined &&
        activePlaybackTurnIdRef.current !== normalizedTurnId;

      activeLiveSourcesRef.current.add(src);
      const sourceTurnKey = normalizedTurnId ?? 0;
      let turnSources = activeSourcesByTurnRef.current.get(sourceTurnKey);
      if (!turnSources) {
        turnSources = new Set();
        activeSourcesByTurnRef.current.set(sourceTurnKey, turnSources);
      }
      turnSources.add(src);
      if (normalizedTurnId !== undefined) {
        activePlaybackTurnIdRef.current = normalizedTurnId;
      }
      setLiveState('speaking');
      const chunkGen = liveSessionGenRef.current;
      const sourceWs = wsRef.current;

      src.onended = () => {
        src.onended = null;
        try {
          src.disconnect();
          src.buffer = null;
        } catch {
          // Ignore already disconnected/ended source
        }
        activeLiveSourcesRef.current.delete(src);
        let thisTurnDrained = false;
        const perTurnSet = activeSourcesByTurnRef.current.get(sourceTurnKey);
        if (perTurnSet) {
          perTurnSet.delete(src);
          if (perTurnSet.size === 0) {
            activeSourcesByTurnRef.current.delete(sourceTurnKey);
            thisTurnDrained = true;
          }
        }

        const ctxWithLatency = ctx as AudioContext & { outputLatency?: number };
        const hardwareTailMs = computePlaybackHardwareTailMs(
          ctx.baseLatency,
          ctxWithLatency.outputLatency,
          { isBluetooth: Boolean(trackDiagnosticsRef.current?.isBluetoothLabel) }
        );

        // Emit per-turn playback end the exact moment this turn's final scheduled Web Audio
        // source finishes AND its server stream has completed — even if a later full-duplex
        // turn is already queued behind it in Web Audio. During simultaneous speech, keep
        // playback_progress open across mid-turn clause buffer drains until turnComplete.
        const hasReceivedTurnComplete =
          normalizedTurnId !== undefined &&
          turnCompleteReceivedTurnIdsRef.current.has(normalizedTurnId);
        const simultaneousTurnStillOpen =
          normalizedTurnId !== undefined &&
          !hasReceivedTurnComplete &&
          isSimultaneousActive();
        if (
          thisTurnDrained &&
          normalizedTurnId !== undefined &&
          !respondingTurnIdsRef.current.has(normalizedTurnId) &&
          !playbackEndedSentTurnIdsRef.current.has(normalizedTurnId) &&
          !simultaneousTurnStillOpen &&
          liveSessionGenRef.current === chunkGen &&
          liveReadyRef.current &&
          wsRef.current === sourceWs &&
          isEffectiveFullDuplex() &&
          wsRef.current?.readyState === WebSocket.OPEN
        ) {
          safeWsSend(
            wsRef.current,
            JSON.stringify({
              type: 'playbackState',
              state: 'ended',
              turnId: normalizedTurnId,
              hardwareTailMs,
            })
          );
          playbackEndedSentTurnIdsRef.current.add(normalizedTurnId);
        }

        if (activeLiveSourcesRef.current.size === 0) {
          const endedTurnId = activePlaybackTurnIdRef.current;
          activePlaybackTurnIdRef.current = null;
          firstLiveBurstStartAtRef.current = 0;
          if (activeBurstGainRef.current) {
            try {
              activeBurstGainRef.current.disconnect();
            } catch {
              // Ignore disconnect error
            }
            activeBurstGainRef.current = null;
          }
          healthMonitorRef.current.onPlaybackCleared();
          // Account for OS/DAC/Bluetooth output pipeline latency after Web Audio finishes rendering
          livePlaybackEndedAtRef.current = Date.now() + hardwareTailMs;
          if (
            normalizedTurnId === undefined &&
            liveSessionGenRef.current === chunkGen &&
            liveReadyRef.current &&
            wsRef.current === sourceWs &&
            isEffectiveFullDuplex() &&
            wsRef.current?.readyState === WebSocket.OPEN
          ) {
            safeWsSend(
              wsRef.current,
              JSON.stringify({
                type: 'playbackState',
                state: 'ended',
                ...(endedTurnId && endedTurnId > 0
                  ? { turnId: endedTurnId }
                  : {}),
                hardwareTailMs,
              })
            );
          }
          if (finishingTurnRef.current && finishTurnDoneRef.current) {
            const drainMs = computePlaybackDrainTailMs(hardwareTailMs);
            if (tailDrainTimerRef.current !== null) {
              window.clearTimeout(tailDrainTimerRef.current);
            }
            tailDrainTimerRef.current = window.setTimeout(() => {
              tailDrainTimerRef.current = null;
              if (
                liveSessionGenRef.current === chunkGen &&
                activeLiveSourcesRef.current.size === 0 &&
                finishingTurnRef.current &&
                finishTurnDoneRef.current
              ) {
                stopLiveStream();
              }
            }, drainMs);
            return;
          }
          if (
            pendingGoAwayReconnectRef.current &&
            respondingTurnIdsRef.current.size === 0 &&
            !turnBufferRef.current.hasAnyContent() &&
            !speechGateRef.current.isGateOpen() &&
            reconnectFnRef.current
          ) {
            pendingGoAwayReconnectRef.current = false;
            reconnectFnRef.current(liveSessionGenRef.current, 60);
            return;
          }
          // In Auto Live, let the AdaptiveEchoShield flip liveState to 'listening' the exact
          // millisecond the mic actually reopens (unless already muted, which transitions right away).
          // Full-duplex sessions never close the mic, so flip straight back to 'listening'.
          if (
            liveReadyRef.current &&
            !finishingTurnRef.current &&
            respondingTurnIdsRef.current.size === 0 &&
            (liveTurnModeRef.current !== 'auto' ||
              liveMutedRef.current ||
              autoPausedForUnlockRef.current ||
              isEffectiveFullDuplex())
          ) {
            setLiveState(
              liveMutedRef.current || autoPausedForUnlockRef.current
                ? 'muted'
                : 'listening'
            );
          }
        }
      };

      try {
        src.start(startAt);
      } catch {
        activeLiveSourcesRef.current.delete(src);
        const perTurnSet = activeSourcesByTurnRef.current.get(sourceTurnKey);
        if (perTurnSet) {
          perTurnSet.delete(src);
          if (perTurnSet.size === 0) {
            activeSourcesByTurnRef.current.delete(sourceTurnKey);
          }
        }
        if (activeLiveSourcesRef.current.size === 0) {
          firstLiveBurstStartAtRef.current = 0;
          if (activeBurstGainRef.current) {
            try {
              activeBurstGainRef.current.disconnect();
            } catch {
              // Ignore disconnect error
            }
            activeBurstGainRef.current = null;
          }
        }
        try {
          src.disconnect();
        } catch {
          // Ignore disconnect error
        }
        return;
      }
      nextStartTimeRef.current = startAt + buffer.duration;
      const remainingMs = Math.max(
        0,
        (nextStartTimeRef.current - ctx.currentTime) * 1000
      );
      healthMonitorRef.current.onPlaybackScheduled(Date.now(), remainingMs);

      if (
        (isFirstInBurst || isNewPlaybackTurn) &&
        liveReadyRef.current &&
        isEffectiveFullDuplex() &&
        wsRef.current?.readyState === WebSocket.OPEN
      ) {
        const ctxWithLatency = ctx as AudioContext & { outputLatency?: number };
        const hardwareTailMs = computePlaybackHardwareTailMs(
          ctx.baseLatency,
          ctxWithLatency.outputLatency,
          { isBluetooth: Boolean(trackDiagnosticsRef.current?.isBluetoothLabel) }
        );
        const startsInMs = Math.round(Math.max(0, startAt - ctx.currentTime) * 1000);
        safeWsSend(
          wsRef.current,
          JSON.stringify({
            type: 'playbackState',
            state: 'started',
            ...(normalizedTurnId !== undefined
              ? { turnId: normalizedTurnId }
              : {}),
            remainingMs: Math.round(remainingMs),
            hardwareTailMs,
            ...(startsInMs > 0 ? { startsInMs } : {}),
          })
        );
      }
    },
    [
      isEffectiveFullDuplex,
      isSimultaneousActive,
      resolveEffectiveOutputBusConfig,
      stopLiveStream,
      syncDiagnosticsState,
    ]
  );

  const getCapturedManualInputWavBase64 = useCallback((): string | undefined => {
    const chunks = manualInputPcmBufferRef.current.snapshot();
    if (
      chunks.length === 0 ||
      manualInputPcmBufferRef.current.getDurationMs() < MANUAL_MIN_RESCUE_WAV_MS
    ) {
      return undefined;
    }
    return pcmChunksToWavBase64(chunks, targetCaptureSampleRateRef.current);
  }, []);

  const armFinishStallTimer = useCallback(
    (myGen: number, sawStreamingOutput = false) => {
      if (
        liveSessionGenRef.current !== myGen ||
        !finishingTurnRef.current ||
        finishTurnDoneRef.current
      ) {
        return;
      }
      if (sawStreamingOutput) {
        finishHasStreamedOutputRef.current = true;
      }
      if (finishStartedAtRef.current === 0) {
        finishStartedAtRef.current = Date.now();
      }
      const elapsedFinishMs = Date.now() - finishStartedAtRef.current;
      if (
        elapsedFinishMs >= LIVE_TURN_MAX_TOTAL_MS &&
        finishSafetyTimerRef.current !== null
      ) {
        // Hard turn ceiling reached — let the already-armed safety timer fire instead of resetting it
        return;
      }
      const idleMs = resolveManualFinishFailsafeMs(
        turnBufferRef.current.hasAnyContent(),
        finishHasStreamedOutputRef.current
      );
      const delayMs = computeActivityBoundedTimeoutMs({
        idleTimeoutMs: idleMs,
        elapsedMs: elapsedFinishMs,
        maxTotalMs: LIVE_TURN_MAX_TOTAL_MS,
      });

      if (finishSafetyTimerRef.current !== null) {
        window.clearTimeout(finishSafetyTimerRef.current);
      }
      finishSafetyTimerRef.current = window.setTimeout(() => {
        finishSafetyTimerRef.current = null;
        if (
          liveSessionGenRef.current !== myGen ||
          !finishingTurnRef.current ||
          finishTurnDoneRef.current
        ) {
          return;
        }
        finishTurnDoneRef.current = true;
        const cb = onUpdateRef.current;
        const capturedChunks = takeTurnAudioChunks(liveTurnAudioChunksRef.current);
        const turnAudioDataUrl = pcm24kChunksToWavDataUrl(capturedChunks, 24000);
        const inputAudioBase64 = getCapturedManualInputWavBase64();
        if (activeLiveSourcesRef.current.size === 0) {
          stopLiveStream();
          cb?.({
            turnComplete: true,
            turnAudioDataUrl,
            inputAudioBase64,
            inputAudioMimeType: inputAudioBase64 ? 'audio/wav' : undefined,
          });
        } else {
          // Detach and close the socket so a late server turnComplete cannot fire a
          // duplicate turnComplete / rescue while buffered Web Audio finishes playing.
          const staleWs = wsRef.current;
          wsRef.current = null;
          liveReadyRef.current = false;
          if (heartbeatRef.current !== null) {
            window.clearInterval(heartbeatRef.current);
            heartbeatRef.current = null;
          }
          if (staleWs) {
            staleWs.onopen = null;
            staleWs.onclose = null;
            staleWs.onerror = null;
            staleWs.onmessage = null;
            try {
              staleWs.close();
            } catch {
              // Ignore close errors
            }
          }
          manualInputPcmBufferRef.current.clear();
          cb?.({
            turnComplete: true,
            turnAudioDataUrl,
            inputAudioBase64,
            inputAudioMimeType: inputAudioBase64 ? 'audio/wav' : undefined,
          });
          armPlaybackWatchdog(myGen);
        }
      }, delayMs);
    },
    [armPlaybackWatchdog, getCapturedManualInputWavBase64, stopLiveStream]
  );

  const finishLiveTurn = useCallback(() => {
    if (finishingTurnRef.current) return;

    // If user released right after pressing while getUserMedia is still initializing,
    // mark pending finish and arm stall failsafe so UI can never get stuck in 'translating'.
    if (isStartingMicRef.current) {
      finishingTurnRef.current = true;
      pendingFinishAfterReadyRef.current = true;
      finishStartedAtRef.current = Date.now();
      setLiveState('translating');
      armFinishStallTimer(liveSessionGenRef.current, false);
      return;
    }

    const ws = wsRef.current;
    const isLocalManualFallback =
      liveTurnModeRef.current === 'manual' &&
      micPipelineActiveRef.current &&
      (!ws ||
        (ws.readyState !== WebSocket.OPEN &&
          ws.readyState !== WebSocket.CONNECTING));
    if (
      !isLocalManualFallback &&
      (!ws ||
        (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING))
    ) {
      const cb = onUpdateRef.current;
      const inputAudioBase64 = getCapturedManualInputWavBase64();
      stopLiveStream();
      cb?.({
        turnComplete: true,
        inputAudioBase64,
        inputAudioMimeType: inputAudioBase64 ? 'audio/wav' : undefined,
      });
      return;
    }

    // Re-unlock shared AudioContext synchronously on Done tap for iOS Safari
    if (
      liveAudioCtxRef.current &&
      shouldResumeAudioContextState(liveAudioCtxRef.current.state)
    ) {
      liveAudioCtxRef.current.resume().catch(() => {});
    }

    finishingTurnRef.current = true;
    finishTurnDoneRef.current = false;
    setLiveState('translating');

    const myGen = liveSessionGenRef.current;

    const finalizeCaptureAndSendEnd = () => {
      if (liveSessionGenRef.current !== myGen) return;
      drainingManualReleaseRef.current = false;

      if (
        shouldMarkAudioContextSuspectOnTurnEnd({
          turnMode: liveTurnModeRef.current,
          framesReceived: micFramesReceivedInTurnRef.current,
          nonZeroFrames: nonZeroMicFramesInTurnRef.current,
        })
      ) {
        audioCtxSuspectRef.current = true;
      }

      // Grab pending Hann-sinc resampler lookahead samples BEFORE stopping capture,
      // then flush right before manual activityEnd so tail syllables are never clipped.
      const pendingResampler = resamplerRef.current;
      stopLiveMicCaptureOnly(!liveReadyRef.current);
      if (liveTurnModeRef.current === 'manual') {
        flushPendingResamplerSamples(pendingResampler, liveReadyRef.current);
      }
      if (
        liveAudioCtxRef.current &&
        shouldResumeAudioContextState(liveAudioCtxRef.current.state)
      ) {
        liveAudioCtxRef.current.resume().catch(() => {});
      }

      // Immediately start playing any translated audio already buffered while user was speaking
      if (deferredManualAudioRef.current.length > 0) {
        const queuedAudio = deferredManualAudioRef.current;
        deferredManualAudioRef.current = [];
        for (const chunk of queuedAudio) {
          scheduleLivePcmChunk(chunk);
        }
      }

      const activeWs = wsRef.current;
      if (liveReadyRef.current && activeWs && activeWs.readyState === WebSocket.OPEN) {
        if (liveTurnModeRef.current === 'manual') {
          if (sentAudioFramesInTurnRef.current === 0) {
            // Never send an empty activityEnd (0 bytes triggers Gemini Live Precondition failure)
            const cb = onUpdateRef.current;
            const inputAudioBase64 = getCapturedManualInputWavBase64();
            stopLiveStream();
            cb?.({
              turnComplete: true,
              inputAudioBase64,
              inputAudioMimeType: inputAudioBase64 ? 'audio/wav' : undefined,
            });
            return;
          }
          // LiveSessionProtocolGuard on the server appends the canonical 200ms trailing
          // lookahead silence before forwarding activityEnd/finalize.
          activityEndSentRef.current = true;
          safeWsSend(activeWs, JSON.stringify({ type: 'activityEnd' }));
        } else if (sentAudioFramesInTurnRef.current > 0) {
          safeWsSend(activeWs, JSON.stringify({ type: 'audioStreamEnd' }));
        } else {
          const cb = onUpdateRef.current;
          const inputAudioBase64 = getCapturedManualInputWavBase64();
          stopLiveStream();
          cb?.({
            turnComplete: true,
            inputAudioBase64,
            inputAudioMimeType: inputAudioBase64 ? 'audio/wav' : undefined,
          });
          return;
        }
      } else if (
        !activeWs ||
        (activeWs.readyState !== WebSocket.OPEN &&
          activeWs.readyState !== WebSocket.CONNECTING)
      ) {
        // WS fell back to local manual WAV capture — hand captured WAV straight to /api/voice-turn rescue
        const cb = onUpdateRef.current;
        const inputAudioBase64 = getCapturedManualInputWavBase64();
        stopLiveStream();
        cb?.({
          turnComplete: true,
          inputAudioBase64,
          inputAudioMimeType: inputAudioBase64 ? 'audio/wav' : undefined,
        });
        return;
      } else {
        // Handshake still in progress: let ws.onmessage('ready') flush preReadyQueueRef and finish
        pendingFinishAfterReadyRef.current = true;
      }

      // Activity-refreshed stall failsafe: stays armed across long translations while
      // transcript/audio chunks keep streaming, and rescues cleanly if upstream truly stalls.
      finishStartedAtRef.current = Date.now();
      finishHasStreamedOutputRef.current =
        activeLiveSourcesRef.current.size > 0 || turnProducedAudioRef.current;
      armFinishStallTimer(myGen, finishHasStreamedOutputRef.current);
    };

    // In manual push-to-talk mode, drain mic audio after release so final syllables
    // of short words like "yes" and hardware AudioWorklet buffers aren't clipped off.
    const releaseDrainMs = Math.max(
      0,
      clientDevConfigRef.current.manualReleaseDrainMs
    );
    if (
      liveTurnModeRef.current === 'manual' &&
      micPipelineActiveRef.current &&
      releaseDrainMs > 0
    ) {
      drainingManualReleaseRef.current = true;
      if (finishDrainTimerRef.current !== null) {
        window.clearTimeout(finishDrainTimerRef.current);
      }
      finishDrainTimerRef.current = window.setTimeout(() => {
        finishDrainTimerRef.current = null;
        finalizeCaptureAndSendEnd();
      }, releaseDrainMs);
    } else {
      finalizeCaptureAndSendEnd();
    }
  }, [
    armFinishStallTimer,
    flushPendingResamplerSamples,
    getCapturedManualInputWavBase64,
    scheduleLivePcmChunk,
    stopLiveMicCaptureOnly,
    stopLiveStream,
  ]);

  const interruptLivePlayback = useCallback(() => {
    const cancelledTurnId = activePlaybackTurnIdRef.current;
    if (cancelledTurnId !== null) {
      cancelledPlaybackTurnIdsRef.current.add(cancelledTurnId);
    }
    for (const queuedId of liveTurnAudioChunksRef.current.keys()) {
      cancelledPlaybackTurnIdsRef.current.add(queuedId);
      liveTurnAudioChunksRef.current.delete(queuedId);
    }
    for (const activeTurn of turnBufferRef.current.getActiveTurns()) {
      if (activeTurn.output.trim()) {
        cancelledPlaybackTurnIdsRef.current.add(activeTurn.turnId);
      }
    }
    // On direct Gemini Live (un-keyed turnId 0), ONLY latch 0 if the upstream turn is still
    // actively streaming — never after turnComplete has already arrived, which would silently
    // drop the entire audio of the NEXT turn.
    if (
      !sessionModelRef.current.startsWith('soniox-') &&
      respondingTurnIdsRef.current.has(0)
    ) {
      cancelledPlaybackTurnIdsRef.current.add(0);
    }
    while (cancelledPlaybackTurnIdsRef.current.size > 32) {
      const oldest = cancelledPlaybackTurnIdsRef.current.values().next().value;
      if (oldest === undefined) break;
      cancelledPlaybackTurnIdsRef.current.delete(oldest);
    }

    // In full-duplex Auto Live, the server already collapses echo windows on cancelPlayback,
    // so never engage a 160ms client forcedHoldUntil that wipes live speech & pre-roll.
    const holdMs = isEffectiveFullDuplex() ? 0 : 160;
    stopAllLiveOutputAudio(holdMs);
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN && liveReadyRef.current) {
      safeWsSend(
        ws,
        JSON.stringify(
          cancelledTurnId && cancelledTurnId > 0
            ? { type: 'cancelPlayback', turnId: cancelledTurnId }
            : { type: 'cancelPlayback' }
        )
      );
    }
    if (finishingTurnRef.current) {
      finishTurnDoneRef.current = true;
      stopLiveStream();
      return;
    }
    if (
      pendingGoAwayReconnectRef.current &&
      respondingTurnIdsRef.current.size === 0 &&
      activeLiveSourcesRef.current.size === 0 &&
      !turnBufferRef.current.hasAnyContent() &&
      reconnectFnRef.current
    ) {
      pendingGoAwayReconnectRef.current = false;
      reconnectFnRef.current(liveSessionGenRef.current, 60);
      return;
    }
    if (liveReadyRef.current) {
      setLiveState(
        liveMutedRef.current || autoPausedForUnlockRef.current
          ? 'muted'
          : 'listening'
      );
    }
  }, [isEffectiveFullDuplex, stopAllLiveOutputAudio, stopLiveStream]);

  const setVoiceOutputMuted = useCallback(
    (muted: boolean, stopPlayback = true) => {
      voiceOutputMutedRef.current = muted;
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN && liveReadyRef.current) {
        safeWsSend(ws, JSON.stringify({ type: 'voiceOutputUpdate', muted }));
      }
      if (muted && stopPlayback) {
        // Drop partial pre-mute chunks so the turn doesn't cache a truncated replay WAV
        liveTurnAudioChunksRef.current.clear();
        const muteHoldMs =
          activeLiveSourcesRef.current.size === 0 || isEffectiveFullDuplex()
            ? 0
            : 220;
        stopAllLiveOutputAudio(muteHoldMs);
        stopAudioPlayback();
        if (finishingTurnRef.current && finishTurnDoneRef.current) {
          stopLiveStream();
          return;
        }
        if (
          pendingGoAwayReconnectRef.current &&
          respondingTurnIdsRef.current.size === 0 &&
          activeLiveSourcesRef.current.size === 0 &&
          !turnBufferRef.current.hasAnyContent() &&
          reconnectFnRef.current
        ) {
          pendingGoAwayReconnectRef.current = false;
          reconnectFnRef.current(liveSessionGenRef.current, 60);
          return;
        }
        if (liveReadyRef.current && !finishingTurnRef.current) {
          setLiveState(
            liveMutedRef.current || autoPausedForUnlockRef.current
              ? 'muted'
              : 'listening'
          );
        }
      }
    },
    [isEffectiveFullDuplex, stopAllLiveOutputAudio, stopAudioPlayback, stopLiveStream]
  );

  const commitLiveTurn = useCallback(() => {
    const ws = wsRef.current;
    const canFlushTurn =
      sentAudioFramesInTurnRef.current > 0 ||
      (liveTurnModeRef.current === 'auto' &&
        turnBufferRef.current.hasPendingInputOnly());
    if (
      ws &&
      ws.readyState === WebSocket.OPEN &&
      liveReadyRef.current &&
      canFlushTurn
    ) {
      if (liveTurnModeRef.current === 'manual') {
        flushPendingResamplerSamples(resamplerRef.current, true);
      }
      safeWsSend(
        ws,
        JSON.stringify({
          type:
            liveTurnModeRef.current === 'manual' ? 'activityEnd' : 'audioStreamEnd',
        })
      );
      sentAudioFramesInTurnRef.current = 0;
    }
  }, [flushPendingResamplerSamples]);

  const updateLiveMemory = useCallback((update: LiveMemoryUpdate) => {
    if (!update || typeof update !== 'object') return;
    const payload: {
      type: 'memoryUpdate';
      speakerMemory?: SpeakerMemory;
      sessionGlossary?: string;
      scenePreset?: LiveScenePreset;
      pausePacing?: LivePausePacing;
      simultaneousSpeech?: boolean;
    } = { type: 'memoryUpdate' };
    let hasAny = false;

    if (update.speakerMemory !== undefined) {
      liveSpeakerMemoryRef.current = update.speakerMemory;
      memoryUpdatedMidSessionRef.current = true;
      payload.speakerMemory = update.speakerMemory;
      hasAny = true;
    }
    if (update.sessionGlossary !== undefined) {
      liveSessionGlossaryRef.current = update.sessionGlossary;
      payload.sessionGlossary = update.sessionGlossary;
      hasAny = true;
    }
    if (update.scenePreset !== undefined) {
      liveScenePresetRef.current = update.scenePreset;
      payload.scenePreset = update.scenePreset;
      hasAny = true;
    }
    if (update.pausePacing !== undefined) {
      livePausePacingRef.current = update.pausePacing;
      payload.pausePacing = update.pausePacing;
      hasAny = true;
    }
    if (update.simultaneousSpeech !== undefined) {
      liveSimultaneousSpeechRef.current = update.simultaneousSpeech;
      payload.simultaneousSpeech = update.simultaneousSpeech;
      hasAny = true;
    }

    if (!hasAny) return;
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN && liveReadyRef.current) {
      safeWsSend(ws, JSON.stringify(payload));
    }
  }, []);

  const updateLiveTone = useCallback((nextTone: ToneRegister) => {
    liveToneRef.current = nextTone;
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN && liveReadyRef.current) {
      safeWsSend(ws, JSON.stringify({ type: 'toneUpdate', tone: nextTone }));
    }
  }, []);

  const updateLiveGenders = useCallback(
    (enSpeakerGender: SpeakerGender, thSpeakerGender: SpeakerGender) => {
      liveEnGenderRef.current = enSpeakerGender;
      liveThGenderRef.current = thSpeakerGender;
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN && liveReadyRef.current) {
        safeWsSend(
          ws,
          JSON.stringify({
            type: 'genderUpdate',
            enSpeakerGender,
            thSpeakerGender,
          })
        );
      }
    },
    []
  );

  const updateGatheringSpeaker = useCallback(
    (update: GatheringSpeakerUpdateInput) => {
      const merged = mergeGatheringSpeakerUpdate(
        gatheringSpeakerUpdatesRef.current,
        update
      );
      if (!merged) return;
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN && liveReadyRef.current) {
        safeWsSend(
          ws,
          JSON.stringify({
            type: 'gatheringSpeakerUpdate',
            ...merged.sentUpdate,
          })
        );
      }
    },
    []
  );

  const updateLiveDevConfig = useCallback(
    (overrides: Partial<ServerDevConfig>) => {
      serverDevOverridesRef.current = overrides;
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN && liveReadyRef.current) {
        safeWsSend(
          ws,
          JSON.stringify({
            type: 'devConfigUpdate',
            devConfig: overrides,
          })
        );
      }
    },
    []
  );

  const toggleLiveMute = useCallback(() => {
    if (!isStreamingLiveRef.current) return;
    const now = Date.now();
    // If tapping "Paused — tap to resume" already fired capture-phase pointerdown unlock
    // on this exact tap, ignore the follow-up click so we never flip user mute to true.
    if (
      !liveMutedRef.current &&
      shouldIgnoreMuteClickAfterUnlock(lastUnlockGestureAtRef.current, now)
    ) {
      return;
    }
    if (autoPausedForUnlockRef.current && !liveMutedRef.current) {
      triggerTapUnlockFnRef.current?.();
      return;
    }

    const nextMuted = !liveMutedRef.current;
    liveMutedRef.current = nextMuted;
    setIsLiveMuted(nextMuted);

    if (nextMuted) {
      const ws = wsRef.current;
      if (
        ws &&
        ws.readyState === WebSocket.OPEN &&
        liveReadyRef.current &&
        sentAudioFramesInTurnRef.current > 0
      ) {
        if (liveTurnModeRef.current === 'manual') {
          flushPendingResamplerSamples(resamplerRef.current, true);
        }
        safeWsSend(
          ws,
          JSON.stringify({
            type:
              liveTurnModeRef.current === 'manual'
                ? 'activityEnd'
                : 'audioStreamEnd',
          })
        );
        sentAudioFramesInTurnRef.current = 0;
      }
      speechGateRef.current.onShielded();
      speechProcessorRef.current.resetSpeechHangover();
      lastUiLevelRef.current = 0;
      setAudioLevel(0);
      updateVoiceDetectedState(false);
      if (activeLiveSourcesRef.current.size === 0) {
        setLiveState('muted');
      }
    } else if (liveReadyRef.current) {
      const activeCtx = liveAudioCtxRef.current;
      if (activeCtx && shouldResumeAudioContextState(activeCtx.state)) {
        playSilentAudioUnlockProbe(activeCtx);
        activeCtx.resume().catch(() => {});
      }
      if (awaitingTapUnlockRef.current && triggerTapUnlockFnRef.current) {
        triggerTapUnlockFnRef.current();
        return;
      }
      healthMonitorRef.current.markAudioRecoveryAttempted(now);
      if (liveTurnModeRef.current === 'manual') {
        safeWsSend(wsRef.current, JSON.stringify({ type: 'activityStart' }));
      }
      setLiveState(
        activeLiveSourcesRef.current.size > 0 ? 'speaking' : 'listening'
      );
    } else if (isStreamingLiveRef.current) {
      setLiveState(reconnectingFlagRef.current ? 'reconnecting' : 'connecting');
    }
  }, [flushPendingResamplerSamples, updateVoiceDetectedState]);

  const startLiveStream = useCallback(
    async (
      params: LiveStartParams,
      onUpdate: (update: LiveStreamUpdate) => void
    ) => {
      stopAudioPlayback();
      stopLiveStream();

      manualStopRef.current = false;
      const myGen = liveSessionGenRef.current + 1;
      liveSessionGenRef.current = myGen;
      onUpdateRef.current = onUpdate;
      liveToneRef.current = params.tone;
      liveEnGenderRef.current = params.enSpeakerGender;
      liveThGenderRef.current = params.thSpeakerGender;
      liveSpeakerMemoryRef.current =
        params.getSpeakerMemory?.() ?? params.speakerMemory;
      liveScenePresetRef.current = params.scenePreset;
      liveSessionGlossaryRef.current = params.sessionGlossary;
      livePausePacingRef.current = params.pausePacing;
      liveSimultaneousSpeechRef.current = params.simultaneousSpeech === true;
      sessionLiveModelRef.current = parseLiveModel(params.liveModel);
      memoryUpdatedMidSessionRef.current = false;
      gatheringSpeakerUpdatesRef.current.clear();
      sessionHandleRef.current = null;
      pendingGoAwayReconnectRef.current = false;
      reconnectAttemptsRef.current = 0;
      gateClosedSinceRef.current = 0;
      preReadyQueueBytesRef.current = 0;
      autoSessionStartedAtRef.current = Date.now();
      autoLastConversationAtRef.current = Date.now();

      const turnMode = params.turnMode === 'manual' ? 'manual' : 'auto';
      const initialClientDev = clientDevConfigRef.current;
      speechProcessorRef.current.reset(lastNoiseFloorRef.current);
      echoShieldRef.current.reset();
      echoShieldRef.current.updateConfig({
        decayMinMs: initialClientDev.echoDecayMinMs,
        decayMaxMs: initialClientDev.echoDecayMaxMs,
      });
      speechGateRef.current.reset();
      speechGateRef.current.updateConfig(
        buildSpeechGateConfigFromDev(initialClientDev)
      );
      healthMonitorRef.current.resetAll(Date.now());
      healthMonitorRef.current.updateConfig({
        micStallTimeoutMs: initialClientDev.micStallTimeoutMs,
        inputHangTimeoutMs: initialClientDev.inputHangTimeoutMs,
      });
      recoveringMicRef.current = false;
      reconnectingFlagRef.current = false;
      autoPausedForUnlockRef.current = false;
      setIsAudioUnlockNeeded(false);
      lastUnlockGestureAtRef.current = 0;
      hiddenAtRef.current = 0;
      micRecoveryGenRef.current += 1;
      sessionModelRef.current = '';
      sttRegionRef.current = null;
    sttBackendRef.current = null;
      lastPingSentAtRef.current = 0;
      wsRttMsRef.current = null;
      latestFrameRmsRef.current = 0;
      latestNoiseFloorRef.current = 0;
      latestGateOpenRef.current = false;
      latestShieldReasonRef.current = null;
      captureModeRef.current = null;
      turnInputLastAtByIdRef.current.clear();
      turnFirstOutputRecordedRef.current.clear();
      turnFirstAudioRecordedRef.current.clear();
      clientTtftMsRef.current = null;
      clientTtfaMsRef.current = null;
      latestTurnTelemetryRef.current = null;
      pendingServerRestartKeysRef.current = [];
      trackDiagnosticsRef.current = null;
      runtimeEchoLeakUntilRef.current = 0;
      runtimeEchoLeakTriggerCountRef.current = 0;
      simultaneousEchoHoldUntilRef.current = 0;
      lastRuntimeEchoLeakTriggerAtRef.current = 0;
      narrowbandDetectorRef.current.reset();
      emittedTrackHealthCodesRef.current.clear();
      recordedSpeakingRateTurnIdsRef.current.clear();
      lastHealthEventRef.current = null;
      rtfSheddingUntilRef.current = 0;
      queueBusyUntilRef.current = 0;
      slowTranslationUntilRef.current = 0;
      lastMicClippingEventAtRef.current = 0;
      lastMicLowEventAtRef.current = 0;
      lastDiagnosticsSyncAtRef.current = 0;
      lastDiagnosticsRef.current = INITIAL_LIVE_DIAGNOSTICS;
      setLiveDiagnostics(INITIAL_LIVE_DIAGNOSTICS);
      liveTurnModeRef.current = turnMode;
      if (typeof params.muteVoiceOutput === 'boolean') {
        voiceOutputMutedRef.current = params.muteVoiceOutput;
      }

      // CRITICAL for iOS Safari / iPadOS PWA: reuse ONE native-rate AudioContext synchronously
      // inside the tap gesture so repeated turn-by-turn taps never exhaust hardware AudioContext/Worklet slots.
      const AudioCtx = getAudioContextCtor();
      if (!AudioCtx) {
        throw new Error('Web Audio API is not supported in this browser.');
      }

      let liveCtx = liveAudioCtxRef.current;
      const ctxState = liveCtx ? liveCtx.state : null;
      if (
        shouldRecreateAudioContext({
          state: ctxState,
          previousTurnStalled: audioCtxSuspectRef.current,
          wasBackgrounded: wasBackgroundedSinceCreateRef.current,
        })
      ) {
        liveOutputBusRef.current?.disconnect();
        liveOutputBusRef.current = null;
        if (liveCtx) {
          liveCtx.onstatechange = null;
          if (liveCtx.state !== 'closed') {
            liveCtx.close().catch(() => {});
          }
        }
        liveCtx = new AudioCtx();
        liveAudioCtxRef.current = liveCtx;
        preferScriptProcessorRef.current = false;
        liveOutputBusRef.current = createConfiguredOutputBus(liveCtx);
      } else if (liveCtx && !liveOutputBusRef.current) {
        liveOutputBusRef.current = createConfiguredOutputBus(liveCtx);
      } else {
        syncLiveOutputBusConfig();
      }
      audioCtxSuspectRef.current = false;
      wasBackgroundedSinceCreateRef.current = false;
      wasBackgroundedDuringAutoRef.current = false;
      micFramesReceivedInTurnRef.current = 0;
      nonZeroMicFramesInTurnRef.current = 0;

      const resolveEffectiveCaptureSampleRate = (
        detectedSampleRate: number
      ): 8000 | 16000 => {
        const overrideRate = clientDevConfigRef.current.captureSampleRate;
        if (overrideRate === 8000 || overrideRate === 16000) {
          return overrideRate;
        }
        return resolveTargetCaptureSampleRate(detectedSampleRate);
      };

      const activeLiveCtx = liveCtx!;
      targetCaptureSampleRateRef.current = resolveEffectiveCaptureSampleRate(
        activeLiveCtx.sampleRate
      );
      activeLiveCtx.resume().catch(() => {});
      // Play a 1-sample silent buffer synchronously inside the tap gesture so iOS Safari / PWA
      // immediately activates the hardware render thread after screen lock/unlock.
      playSilentAudioUnlockProbe(activeLiveCtx);
      nextStartTimeRef.current = activeLiveCtx.currentTime;
      firstLiveBurstStartAtRef.current = 0;

      isStreamingLiveRef.current = true;
      setActiveSpeaker(params.speaker);
      setIsStreamingLive(true);
      setLiveState('connecting');
      setIsLiveMuted(false);
      liveReadyRef.current = false;
      liveMutedRef.current = false;
      finishingTurnRef.current = false;
      drainingManualReleaseRef.current = false;
      isStartingMicRef.current = true;
      micCaptureReadyRef.current = false;
      resamplerRef.current = null;
      pendingFinishAfterReadyRef.current = false;
      finishTurnDoneRef.current = false;
      finishStartedAtRef.current = 0;
      finishHasStreamedOutputRef.current = false;
      sentAudioFramesInTurnRef.current = 0;
      activityEndSentRef.current = false;
      detachFailedWsFnRef.current = null;
      preReadyQueueRef.current = [];
      preReadyQueueBytesRef.current = 0;
      manualPreReadyBufferRef.current.clear();
      deferredManualAudioRef.current = [];
      liveTurnAudioChunksRef.current.clear();
      manualInputPcmBufferRef.current.clear();
      forcedHoldUntilRef.current = 0;
      livePlaybackEndedAtRef.current = 0;
      lastSpeechEndedAtRef.current = 0;
      wasSpeakingInTurnRef.current = false;
      respondingTurnIdsRef.current.clear();
      audioProducedTurnIdsRef.current.clear();
      modelRespondingRef.current = false;
      modelRespondingAtRef.current = 0;
      turnProducedAudioRef.current = false;
      turnBufferRef.current.clear();
      turnInputElapsedByIdRef.current.clear();
      lastSpokenOutputTextRef.current = '';
      suppressedTurnIdsRef.current.clear();
      cancelledPlaybackTurnIdsRef.current.clear();
      turnCompleteReceivedTurnIdsRef.current.clear();
      playbackEndedSentTurnIdsRef.current.clear();
      activePlaybackTurnIdRef.current = null;

      const requestMicStream = (): Promise<MediaStream> => {
        let timedOut = false;
        const devConstraints = clientDevConfigRef.current;
        // Soft boolean constraints fix the Speech Enhancement Paradox: keep hardware AEC on
        // while disabling destructive browser NS/AGC that suppresses whispers and Thai tones.
        const gumPromise = navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: devConstraints.echoCancellation,
            noiseSuppression: devConstraints.noiseSuppression,
            autoGainControl: devConstraints.autoGainControl,
            sampleRate: { ideal: 48000 },
          },
        });
        gumPromise.then(
          (lateStream) => {
            if (timedOut) {
              lateStream.getTracks().forEach((t) => t.stop());
            }
          },
          () => {}
        );
        return withTimeout(
          gumPromise,
          GET_USER_MEDIA_TIMEOUT_MS,
          'Microphone took too long to start.'
        ).catch((err) => {
          timedOut = true;
          throw err;
        });
      };

      const waitForUnmutedTrack = (mediaStream: MediaStream, maxWaitMs = 350) =>
        new Promise<boolean>((resolve) => {
          const tracks = mediaStream.getAudioTracks();
          if (hasLiveUnmutedAudioTrack(tracks)) {
            resolve(true);
            return;
          }
          const liveTracks = tracks.filter((t) => t.readyState === 'live');
          if (liveTracks.length === 0) {
            resolve(false);
            return;
          }
          let done = false;
          const finish = (ok: boolean) => {
            if (done) return;
            done = true;
            window.clearTimeout(timer);
            for (const t of liveTracks) {
              t.removeEventListener('unmute', onUnmute);
            }
            resolve(ok);
          };
          const onUnmute = () => {
            if (hasLiveUnmutedAudioTrack(mediaStream.getAudioTracks())) {
              finish(true);
            }
          };
          for (const t of liveTracks) {
            t.addEventListener('unmute', onUnmute);
          }
          const timer = window.setTimeout(() => {
            finish(hasLiveUnmutedAudioTrack(mediaStream.getAudioTracks()));
          }, maxWaitMs);
        });

      const acquireHealthyMicStream = async (): Promise<MediaStream> => {
        let candidate: MediaStream;
        try {
          candidate = await requestMicStream();
        } catch (firstErr) {
          if (
            liveSessionGenRef.current !== myGen ||
            manualStopRef.current ||
            !shouldRetryGetUserMediaError(firstErr)
          ) {
            throw firstErr;
          }
          await new Promise<void>((resolve) =>
            window.setTimeout(resolve, GET_USER_MEDIA_RETRY_DELAY_MS)
          );
          if (liveSessionGenRef.current !== myGen || manualStopRef.current) {
            throw firstErr;
          }
          candidate = await requestMicStream();
        }

        // Right after unlocking an iOS phone, getUserMedia can briefly hand back a muted or
        // stale audio track while AVAudioSession re-activates. Wait briefly and retry once cleanly.
        const healthy = await waitForUnmutedTrack(candidate, 350);
        if (
          !healthy &&
          liveSessionGenRef.current === myGen &&
          !manualStopRef.current
        ) {
          candidate.getTracks().forEach((t) => t.stop());
          await new Promise<void>((resolve) => window.setTimeout(resolve, 180));
          if (liveSessionGenRef.current !== myGen || manualStopRef.current) {
            return candidate;
          }
          candidate = await requestMicStream();
        }
        return candidate;
      };

      // Start microphone acquisition immediately in parallel with WebSocket setup so
      // getUserMedia + unmute wait overlaps with WS/Soniox handshake instead of running serially.
      const micPromise = acquireHealthyMicStream();

      const getSilenceFrameBase64 = (
        inputLen: number,
        sampleRate: number,
        targetSampleRate: 8000 | 16000 = targetCaptureSampleRateRef.current
      ): string => {
        const minLen = targetSampleRate <= 8000 ? 80 : 160;
        const expectedLen = Math.max(
          minLen,
          Math.round((inputLen * targetSampleRate) / Math.max(1, sampleRate))
        );
        let cached = echoSilenceCacheRef.current.get(expectedLen);
        if (!cached) {
          cached = float32ToInt16Base64(new Float32Array(expectedLen));
          echoSilenceCacheRef.current.set(expectedLen, cached);
        }
        return cached;
      };

      const startMicPipeline = (
        forceScriptProcessor = preferScriptProcessorRef.current,
        allowLivenessSelfHeal = true
      ) => {
        const ctx = liveAudioCtxRef.current;
        if (
          micPipelineActiveRef.current ||
          !ctx ||
          ctx.state === 'closed' ||
          !streamRef.current
        ) {
          return;
        }
        if (ctx.state !== 'running') {
          ctx.resume().catch(() => {});
        }
        let source: MediaStreamAudioSourceNode;
        let filterChain: ReturnType<typeof createSpeechFilterChain>;
        try {
          // Keep strong ref to MediaStreamAudioSourceNode so WebKit/Safari GC never silences it
          source = ctx.createMediaStreamSource(streamRef.current);
          filterChain = createSpeechFilterChain(
            ctx,
            source,
            lastNoiseFloorRef.current,
            clientDevConfigRef.current.highPassCutoffHz
          );
        } catch {
          if (
            turnMode === 'auto' &&
            liveSessionGenRef.current === myGen &&
            !manualStopRef.current
          ) {
            armNextTapAudioUnlock();
          }
          return;
        }
        micPipelineActiveRef.current = true;
        micCaptureReadyRef.current = false;
        const resampler = new StreamingFloat32Resampler(
          ctx.sampleRate,
          targetCaptureSampleRateRef.current
        );
        resamplerRef.current = resampler;
        healthMonitorRef.current.markMicPipelineStarted(Date.now());
        const myPipeGen = ++micPipelineGenRef.current;
        const framesBeforeStart = micFramesReceivedInTurnRef.current;

        mediaSourceRef.current = source;
        liveFilterCleanupRef.current = filterChain.disconnect;
        liveFilterSetHighPassHzRef.current = filterChain.setHighPassHz;

        const enqueuePreReadyFrame = (
          audio: string,
          at: number,
          maxFrames: number,
          maxBytes: number
        ) => {
          const bytes = Math.floor((audio.length * 3) / 4);
          preReadyQueueRef.current.push({ audio, at, bytes });
          preReadyQueueBytesRef.current += bytes;
          while (
            preReadyQueueRef.current.length > maxFrames ||
            (preReadyQueueBytesRef.current > maxBytes &&
              preReadyQueueRef.current.length > 1)
          ) {
            const removed = preReadyQueueRef.current.shift();
            if (!removed) break;
            preReadyQueueBytesRef.current = Math.max(
              0,
              preReadyQueueBytesRef.current - removed.bytes
            );
          }
        };

        const handleAudioFrame = (rawSamples: Float32Array) => {
          if (
            liveSessionGenRef.current !== myGen ||
            (finishingTurnRef.current && !drainingManualReleaseRef.current) ||
            (turnMode === 'manual' && activityEndSentRef.current)
          ) {
            return;
          }
          micFramesReceivedInTurnRef.current += 1;
          const activeWs = wsRef.current;
          const wsClosed =
            !activeWs ||
            activeWs.readyState === WebSocket.CLOSING ||
            activeWs.readyState === WebSocket.CLOSED;
          const isReconnectingAuto =
            turnMode === 'auto' && !manualStopRef.current && wsClosed;
          const isManualActive = shouldKeepManualAudioFrame({
            turnMode,
            manualStop: manualStopRef.current,
          });

          if (wsClosed && !isReconnectingAuto && !isManualActive) {
            return;
          }

          if (liveMutedRef.current) {
            healthMonitorRef.current.onAudioFrame(Date.now(), false);
            speechGateRef.current.onShielded();
            speechProcessorRef.current.resetSpeechHangover();
            setAudioLevel(0);
            updateVoiceDetectedState(false);
            return;
          }

          // Adaptive Room-Decay Echo Shield: stays locked during active speaker playback,
          // bypasses immediately in Text-Only mode, and reopens in ~360ms in quiet rooms
          // once speaker reverb settles (up to 920ms cap in echoey spaces).
          const now = Date.now();
          const frameDurationMs =
            ctx.sampleRate > 0 ? (rawSamples.length / ctx.sampleRate) * 1000 : 20;
          const frameRms = computeFrameRms(rawSamples);
          if (frameRms >= MIN_NON_SILENT_MIC_RMS) {
            nonZeroMicFramesInTurnRef.current += 1;
          }
          const targetRate = targetCaptureSampleRateRef.current;
          const effectiveFullDuplex = isEffectiveFullDuplex();
          const shieldDecision = echoShieldRef.current.evaluate({
            now,
            turnMode,
            voiceOutputMuted: voiceOutputMutedRef.current,
            modelResponding: modelRespondingRef.current,
            modelRespondingAt: modelRespondingAtRef.current,
            activeLiveSourcesCount: activeLiveSourcesRef.current.size,
            isExternalPlaybackActive: isExternalPlaybackActiveRef.current,
            playbackEndedAt: Math.max(
              livePlaybackEndedAtRef.current,
              externalPlaybackEndedAtRef.current
            ),
            forcedHoldUntil: forcedHoldUntilRef.current,
            frameRms,
            noiseFloor: lastNoiseFloorRef.current,
            frameDurationMs,
            fullDuplex: effectiveFullDuplex,
            externalPlaybackEndedAt: externalPlaybackEndedAtRef.current,
          });

          if (shieldDecision.shielded) {
            latestFrameRmsRef.current = frameRms;
            latestNoiseFloorRef.current = lastNoiseFloorRef.current;
            latestGateOpenRef.current = false;
            latestShieldReasonRef.current = shieldDecision.reason;
            healthMonitorRef.current.onAudioFrame(now, false);
            speechGateRef.current.onShielded();
            speechProcessorRef.current.resetSpeechHangover();
            if (lastUiLevelRef.current !== 0) {
              lastUiLevelRef.current = 0;
              setAudioLevel(0);
            }
            updateVoiceDetectedState(false);
            // Advance the stateful resampler even while echo-shielded so ScriptProcessor
            // frame sizes don't accumulate rounding drift in the silence clock.
            const shieldPcm = resampler.process(rawSamples);
            const idlePauseMs = clientDevConfigRef.current.idleSilencePauseMs;
            const alreadyIdlePausedOnSoniox =
              idlePauseMs > 0 &&
              sessionModelRef.current.startsWith('soniox-') &&
              gateClosedSinceRef.current > 0 &&
              now - gateClosedSinceRef.current >= idlePauseMs &&
              !turnBufferRef.current.hasAnyContent() &&
              respondingTurnIdsRef.current.size === 0 &&
              activeLiveSourcesRef.current.size === 0;
            if (
              turnMode === 'auto' &&
              !alreadyIdlePausedOnSoniox &&
              shieldPcm.length > 0 &&
              liveReadyRef.current &&
              activeWs &&
              activeWs.readyState === WebSocket.OPEN
            ) {
              const silenceB64 = getSilenceFrameBase64(
                shieldPcm.length,
                targetRate,
                targetRate
              );
              sendLiveAudioFrame(activeWs, silenceB64);
            }
            syncDiagnosticsState(false, now);
            return;
          }

          // Sync UI & subtle haptic tick the exact moment Auto Live's mic unlocks
          if (
            shieldDecision.justReopened &&
            turnMode === 'auto' &&
            liveReadyRef.current &&
            !finishingTurnRef.current &&
            activeLiveSourcesRef.current.size === 0
          ) {
            setLiveState(
              liveMutedRef.current || autoPausedForUnlockRef.current
                ? 'muted'
                : 'listening'
            );
            try {
              navigator.vibrate?.(14);
            } catch {
              // Haptics not supported on all platforms
            }
          }

          // Track firstLiveBurstStartAtRef so isLivePlaybackAudible flips true only once
          // scheduled audio actually starts rendering (not 110 ms early during jitter cushion).
          const hasAudibleLiveSource =
            activeLiveSourcesRef.current.size > 0 &&
            (firstLiveBurstStartAtRef.current <= 0 ||
              ctx.currentTime >= firstLiveBurstStartAtRef.current);
          const isLivePlaybackAudible =
            hasAudibleLiveSource ||
            (livePlaybackEndedAtRef.current > 0 &&
              now < livePlaybackEndedAtRef.current + 350);

          // Use AudioSpeechProcessor strictly for read-only UI metering & ambient noise
          // tracking, while sending clean hardware-AEC + 65Hz high-pass audio directly to
          // ASR so soft whispers, consonants, and deep male Thai tones stay intact.
          // Freeze ambient calibration while live speaker output is audible in full-duplex
          // mode so playback bleed cannot inflate noise thresholds.
          const processed = speechProcessorRef.current.processFrame(
            rawSamples,
            ctx.sampleRate,
            {
              freezeNoiseFloor: isLivePlaybackAudible,
              meterOnly: true,
              frameDurationMs,
            }
          );
          if (!isLivePlaybackAudible) {
            lastNoiseFloorRef.current = processed.noiseFloor;
            filterChain.adaptToAmbient(processed.noiseFloor);
            maybeSendAmbientUpdate(now, false);

            // Detect OS-upsampled 8 kHz Bluetooth HFP tracks reporting 48 kHz via speech-band roll-off.
            // Never guess Bluetooth narrowband from spectral roll-off on built-in phone mics.
            const currentTrackDiag = trackDiagnosticsRef.current;
            const isHardwareNarrowband =
              currentTrackDiag !== null &&
              currentTrackDiag.sampleRateHz > 0 &&
              currentTrackDiag.sampleRateHz <= 8500;
            if (
              processed.isRawSpeech &&
              ctx.sampleRate >= 16000 &&
              currentTrackDiag?.isBluetoothLabel === true &&
              !isHardwareNarrowband
            ) {
              const rollOff = narrowbandDetectorRef.current.pushFrame(
                rawSamples,
                ctx.sampleRate,
                processed.rms
              );
              if (rollOff.narrowbandDetected) {
                if (!currentTrackDiag.narrowbandDetected) {
                  trackDiagnosticsRef.current = {
                    ...currentTrackDiag,
                    narrowbandDetected: true,
                  };
                  if (!emittedTrackHealthCodesRef.current.has('narrowband_bt')) {
                    emittedTrackHealthCodesRef.current.add('narrowband_bt');
                    emitHealthEvent(
                      {
                        code: 'narrowband_bt',
                        severity: 'info',
                        message:
                          'Bluetooth headset narrowband audio detected; clarity may be limited.',
                        detail: `rolloff-ratio:${rollOff.highToCoreRatio.toFixed(4)}`,
                        atMs: now,
                      },
                      now
                    );
                  } else {
                    syncDiagnosticsState(true, now);
                  }
                }
              } else if (
                rollOff.ready &&
                currentTrackDiag.narrowbandDetected
              ) {
                trackDiagnosticsRef.current = {
                  ...currentTrackDiag,
                  narrowbandDetected: false,
                };
                emittedTrackHealthCodesRef.current.delete('narrowband_bt');
                if (lastHealthEventRef.current?.code === 'narrowband_bt') {
                  lastHealthEventRef.current = null;
                }
                syncDiagnosticsState(true, now);
              }
            }
          }
          if (
            now - lastUiLevelAtRef.current >= 55 &&
            Math.abs(processed.uiLevel - lastUiLevelRef.current) >= 0.015
          ) {
            lastUiLevelAtRef.current = now;
            lastUiLevelRef.current = processed.uiLevel;
            setAudioLevel(processed.uiLevel);
          }
          updateVoiceDetectedState(processed.isSpeech);

          const pcmOut = resampler.process(rawSamples);
          if (pcmOut.length === 0) return;
          const encoded = float32ToInt16Base64WithMetrics(pcmOut);
          const base64 = encoded.base64;

          if (turnMode === 'auto') {
            const silenceB64 = getSilenceFrameBase64(
              pcmOut.length,
              targetRate,
              targetRate
            );
            const wasGateOpen = speechGateRef.current.isGateOpen();
            const isSonioxSession = sessionModelRef.current.startsWith('soniox-');
            const devWhisperMode = clientDevConfigRef.current.whisperSafeMode;
            const effectiveWhisperSafe =
              devWhisperMode === 'on'
                ? true
                : devWhisperMode === 'off'
                ? false
                : isSonioxSession;
            const aecConfirmedOn =
              trackDiagnosticsRef.current?.aecStatus === 'on' &&
              !isRuntimeEchoLeakActive(now);
            const simultaneousActive = isSimultaneousActive(now);
            const gated = speechGateRef.current.evaluateFrame({
              pcmBase64: base64,
              silenceBase64: silenceB64,
              samples16kLength: pcmOut.length,
              frameRms: processed.rms,
              noiseFloor: processed.noiseFloor,
              isProcessorSpeech: Boolean(processed.isRawSpeech),
              isRejectedNoise: processed.isRejectedNoise,
              playbackActive: isLivePlaybackAudible,
              now,
              frameDurationMs,
              sampleRate: targetRate,
              whisperSafe: effectiveWhisperSafe,
              aecConfirmedOn,
              coalescePreRoll: isSonioxSession,
              applyBoundaryFade: isSonioxSession,
              simultaneousMode: simultaneousActive,
            });
            latestFrameRmsRef.current = processed.rms;
            latestNoiseFloorRef.current = processed.noiseFloor;
            latestGateOpenRef.current = gated.gateOpen;
            latestShieldReasonRef.current = shieldDecision.reason;
            if (wasGateOpen && !gated.gateOpen) {
              lastSpeechEndedAtRef.current = now;
            }
            healthMonitorRef.current.onAudioFrame(now, gated.gateOpen);
            healthMonitorRef.current.recordAudioFrameMetrics({
              rms: processed.rms,
              noiseFloor: processed.noiseFloor,
              snrDb: processed.snrDb,
              peak: encoded.peak,
              clippedSamples: encoded.clippedSamples,
              sampleCount: pcmOut.length,
              isSpeechActive: !isLivePlaybackAudible && gated.gateOpen,
              isManualActive: false,
              nowMs: now,
            });
            syncDiagnosticsState(false, now);

            // Subtle speakerphone ducking only while simultaneous TTS plays on a non-isolated
            // route and the local speech gate is open; glides smoothly back to full volume.
            const simultaneousDuckGain = resolveSimultaneousSpeakerDuckGain(
              clientDevConfigRef.current.simultaneousSpeakerDuckGain
            );
            const isHeadphoneOutputRoute =
              trackDiagnosticsRef.current?.isBluetoothLabel === true;
            const shouldDuckSimultaneousOutput =
              simultaneousActive &&
              isLivePlaybackAudible &&
              gated.gateOpen &&
              !isHeadphoneOutputRoute;
            scheduleLiveOutputDuck(
              shouldDuckSimultaneousOutput ? simultaneousDuckGain : 1
            );

            // Fresh user speech burst while idle clears any stale echo suppression latches
            if (
              !wasGateOpen &&
              gated.gateOpen &&
              !modelRespondingRef.current &&
              activeLiveSourcesRef.current.size === 0
            ) {
              suppressedTurnIdsRef.current.clear();
            }

            if (
              !liveReadyRef.current ||
              !activeWs ||
              activeWs.readyState !== WebSocket.OPEN
            ) {
              if (gated.gateOpen) {
                gateClosedSinceRef.current = 0;
                for (const frame of gated.framesToSend) {
                  enqueuePreReadyFrame(
                    frame,
                    now,
                    150,
                    AUTO_PRE_READY_MAX_BYTES
                  );
                }
              }
              return;
            }

            if (gated.gateOpen) {
              gateClosedSinceRef.current = 0;
              for (const frame of gated.framesToSend) {
                if (sendLiveAudioFrame(activeWs, frame)) {
                  sentAudioFramesInTurnRef.current += 1;
                }
              }
              return;
            }

            if (gateClosedSinceRef.current === 0) {
              gateClosedSinceRef.current = now;
            }
            // On Soniox sessions (which maintain liveness via 5s JSON ping/pong),
            // stop streaming redundant zero-PCM frames after idleSilencePauseMs (0 disables)
            // so forgotten sessions do not waste mobile bandwidth while keeping pauses continuous.
            const idlePauseMs = clientDevConfigRef.current.idleSilencePauseMs;
            const shouldPauseIdleSilence =
              idlePauseMs > 0 &&
              sessionModelRef.current.startsWith('soniox-') &&
              now - gateClosedSinceRef.current >= idlePauseMs &&
              !turnBufferRef.current.hasAnyContent() &&
              respondingTurnIdsRef.current.size === 0 &&
              activeLiveSourcesRef.current.size === 0;
            if (!shouldPauseIdleSilence) {
              for (const frame of gated.framesToSend) {
                if (!sendLiveAudioFrame(activeWs, frame)) break;
              }
            }
            return;
          }

          latestFrameRmsRef.current = processed.rms;
          latestNoiseFloorRef.current = processed.noiseFloor;
          latestGateOpenRef.current = !finishingTurnRef.current;
          latestShieldReasonRef.current = shieldDecision.reason;
          healthMonitorRef.current.recordAudioFrameMetrics({
            rms: processed.rms,
            noiseFloor: processed.noiseFloor,
            snrDb: processed.snrDb,
            peak: encoded.peak,
            clippedSamples: encoded.clippedSamples,
            sampleCount: pcmOut.length,
            isSpeechActive: processed.isSpeech,
            isManualActive: !finishingTurnRef.current,
            nowMs: now,
          });
          syncDiagnosticsState(false, now);

          // Manual push-to-talk mode: retain up to 60s of PCM for short-word/fallback
          // rescue and buffer up to 30s of pre-ready audio without dropping opening syllables.
          const manualFrameDurationMs = computePcm16FrameDurationMs(
            pcmOut.length,
            targetRate
          );
          manualInputPcmBufferRef.current.push(base64, manualFrameDurationMs);
          if (
            !liveReadyRef.current ||
            !activeWs ||
            activeWs.readyState !== WebSocket.OPEN
          ) {
            const pushResult = manualPreReadyBufferRef.current.push(
              base64,
              manualFrameDurationMs
            );
            if (pushResult.overflowed) {
              // Never shift-drop opening syllables: switch cleanly to local WAV rescue.
              detachFailedWsFnRef.current?.();
            }
            return;
          }

          if (sendLiveAudioFrame(activeWs, base64)) {
            sentAudioFramesInTurnRef.current += 1;
          }
        };

        const fallbackCaptureNodesOnly = () => {
          if (
            liveSessionGenRef.current !== myGen ||
            micPipelineGenRef.current !== myPipeGen ||
            manualStopRef.current ||
            !micPipelineActiveRef.current ||
            !streamRef.current
          ) {
            return;
          }
          preferScriptProcessorRef.current = true;
          micPipelineActiveRef.current = false;
          micPipelineGenRef.current += 1;
          if (micCaptureCleanupRef.current) {
            micCaptureCleanupRef.current();
            micCaptureCleanupRef.current = null;
          }
          if (liveFilterCleanupRef.current) {
            liveFilterCleanupRef.current();
            liveFilterCleanupRef.current = null;
          }
          if (mediaSourceRef.current) {
            try {
              mediaSourceRef.current.disconnect();
            } catch {
              // Ignore disconnect errors
            }
            mediaSourceRef.current = null;
          }
          // CRITICAL: Keep the gesture-unlocked AudioContext alive — never close/recreate
          // an AudioContext inside setTimeout (mobile browsers autoplay-block non-gesture contexts).
          if (
            liveAudioCtxRef.current &&
            shouldResumeAudioContextState(liveAudioCtxRef.current.state)
          ) {
            liveAudioCtxRef.current.resume().catch(() => {});
          }
          startMicPipeline(true, false);
        };

        const devCaptureMode = clientDevConfigRef.current.captureNodeMode;
        const effectiveForceScriptProcessor =
          devCaptureMode === 'script-processor'
            ? true
            : devCaptureMode === 'worklet'
            ? false
            : forceScriptProcessor;
        const preferWorklet = devCaptureMode === 'worklet';

        // Guard against a hung audioWorklet.addModule() promise
        if (
          allowLivenessSelfHeal &&
          !effectiveForceScriptProcessor &&
          !preferWorklet
        ) {
          if (micLivenessTimerRef.current !== null) {
            window.clearTimeout(micLivenessTimerRef.current);
          }
          micLivenessTimerRef.current = window.setTimeout(() => {
            micLivenessTimerRef.current = null;
            const activeCtx = liveAudioCtxRef.current;
            if (!activeCtx || activeCtx.state !== 'running') {
              return;
            }
            fallbackCaptureNodesOnly();
          }, MIC_WORKLET_ATTACH_TIMEOUT_MS);
        }

        attachMicCaptureNode(ctx, filterChain.outputNode, handleAudioFrame, {
          forceScriptProcessor: effectiveForceScriptProcessor,
          preferWorklet,
        })
          .then((handle) => {
            if (micLivenessTimerRef.current !== null && micPipelineGenRef.current === myPipeGen) {
              window.clearTimeout(micLivenessTimerRef.current);
              micLivenessTimerRef.current = null;
            }
            if (
              liveSessionGenRef.current !== myGen ||
              micPipelineGenRef.current !== myPipeGen ||
              !micPipelineActiveRef.current
            ) {
              handle.disconnect();
              return;
            }
            if (
              finishingTurnRef.current &&
              pendingFinishAfterReadyRef.current &&
              turnMode === 'manual' &&
              !drainingManualReleaseRef.current
            ) {
              const deferredDrainMs = Math.max(
                0,
                clientDevConfigRef.current.manualReleaseDrainMs
              );
              if (deferredDrainMs > 0) {
                drainingManualReleaseRef.current = true;
                if (finishDrainTimerRef.current !== null) {
                  window.clearTimeout(finishDrainTimerRef.current);
                }
                finishDrainTimerRef.current = window.setTimeout(() => {
                  finishDrainTimerRef.current = null;
                  completeDeferredManualFinish();
                }, deferredDrainMs);
              } else {
                completeDeferredManualFinish();
              }
            }
            if (finishingTurnRef.current && !drainingManualReleaseRef.current) {
              isStartingMicRef.current = false;
              handle.disconnect();
              return;
            }
            micCaptureCleanupRef.current = handle.disconnect;
            captureModeRef.current = handle.mode;
            isStartingMicRef.current = false;
            micCaptureReadyRef.current = true;
            if (liveAudioCtxRef.current?.state === 'running') {
              autoPausedForUnlockRef.current = false;
              awaitingTapUnlockRef.current = false;
              setIsAudioUnlockNeeded(false);
              syncDiagnosticsState(true);
            } else {
              syncDiagnosticsState(true);
            }
            if (
              !finishingTurnRef.current &&
              activeLiveSourcesRef.current.size === 0 &&
              (turnMode === 'manual' || liveReadyRef.current)
            ) {
              setLiveState(
                liveMutedRef.current || autoPausedForUnlockRef.current
                  ? 'muted'
                  : 'listening'
              );
            }

            // Post-attach callback liveness watchdog: ONLY swaps AudioWorklet -> ScriptProcessor
            // on the SAME AudioContext if zero callbacks fired at all after attaching.
            // Quiet pauses before speaking still produce audio frames and NEVER trigger this.
            if (allowLivenessSelfHeal && !preferWorklet && handle.mode === 'worklet') {
              micLivenessTimerRef.current = window.setTimeout(() => {
                micLivenessTimerRef.current = null;
                const activeCtx = liveAudioCtxRef.current;
                if (
                  liveSessionGenRef.current !== myGen ||
                  micPipelineGenRef.current !== myPipeGen ||
                  manualStopRef.current ||
                  !micPipelineActiveRef.current ||
                  !streamRef.current ||
                  !activeCtx ||
                  activeCtx.state !== 'running'
                ) {
                  return;
                }
                const framesDelta =
                  micFramesReceivedInTurnRef.current - framesBeforeStart;
                if (
                  !shouldFallbackToScriptProcessor({
                    framesReceived: framesDelta,
                    isWorkletMode: handle.mode === 'worklet',
                  })
                ) {
                  return;
                }
                fallbackCaptureNodesOnly();
              }, MIC_CAPTURE_LIVENESS_MS);
            }
          })
          .catch(() => {
            if (micPipelineGenRef.current === myPipeGen) {
              if (micLivenessTimerRef.current !== null) {
                window.clearTimeout(micLivenessTimerRef.current);
                micLivenessTimerRef.current = null;
              }
              if (liveFilterCleanupRef.current) {
                liveFilterCleanupRef.current();
                liveFilterCleanupRef.current = null;
              }
              if (mediaSourceRef.current) {
                try {
                  mediaSourceRef.current.disconnect();
                } catch {
                  // Ignore disconnect errors
                }
                mediaSourceRef.current = null;
              }
              micPipelineActiveRef.current = false;
              micCaptureReadyRef.current = false;
              isStartingMicRef.current = false;
              if (
                finishingTurnRef.current &&
                pendingFinishAfterReadyRef.current &&
                turnMode === 'manual'
              ) {
                completeDeferredManualFinish();
              } else if (
                turnMode === 'auto' &&
                liveSessionGenRef.current === myGen &&
                !manualStopRef.current
              ) {
                armNextTapAudioUnlock();
              }
            }
          });
      };

      const clearNextTapAudioUnlock = () => {
        if (audioUnlockCleanupRef.current) {
          audioUnlockCleanupRef.current();
          audioUnlockCleanupRef.current = null;
        }
        awaitingTapUnlockRef.current = false;
        autoPausedForUnlockRef.current = false;
        setIsAudioUnlockNeeded(false);
        triggerTapUnlockFnRef.current = null;
        syncDiagnosticsState(true);
      };

      const attachAudioContextStateListener = (targetCtx: AudioContext) => {
        targetCtx.onstatechange = () => {
          if (
            liveSessionGenRef.current !== myGen ||
            manualStopRef.current ||
            liveAudioCtxRef.current !== targetCtx
          ) {
            return;
          }
          const isHidden =
            typeof document !== 'undefined' &&
            document.visibilityState === 'hidden';
          if (shouldResumeAudioContextState(targetCtx.state)) {
            if (!isHidden) {
              targetCtx.resume().catch(() => {});
            }
            return;
          }
          if (targetCtx.state === 'running') {
            const wasAwaitingUnlock =
              awaitingTapUnlockRef.current || autoPausedForUnlockRef.current;
            if (wasAwaitingUnlock) {
              clearNextTapAudioUnlock();
            }
            if (
              turnMode === 'auto' &&
              !micPipelineActiveRef.current &&
              streamRef.current &&
              hasLiveUnmutedAudioTrack(streamRef.current.getAudioTracks())
            ) {
              startMicPipeline();
            } else if (
              wasAwaitingUnlock &&
              liveReadyRef.current &&
              !finishingTurnRef.current &&
              micCaptureReadyRef.current
            ) {
              setLiveState(
                activeLiveSourcesRef.current.size > 0
                  ? 'speaking'
                  : liveMutedRef.current
                  ? 'muted'
                  : 'listening'
              );
            }
          }
        };
      };

      const armNextTapAudioUnlock = () => {
        if (typeof document === 'undefined') return;
        clearNextTapAudioUnlock();
        awaitingTapUnlockRef.current = true;
        setIsAudioUnlockNeeded(true);
        if (turnMode === 'auto') {
          autoPausedForUnlockRef.current = true;
          if (
            liveReadyRef.current &&
            !finishingTurnRef.current &&
            activeLiveSourcesRef.current.size === 0
          ) {
            setLiveState('muted');
          }
        }
        syncDiagnosticsState(true);
        const cleanup = () => {
          document.removeEventListener('pointerdown', onUnlockGesture, true);
          document.removeEventListener('touchstart', onUnlockGesture, true);
          document.removeEventListener('keydown', onUnlockGesture, true);
        };
        const onUnlockGesture = () => {
          cleanup();
          if (audioUnlockCleanupRef.current === cleanup) {
            audioUnlockCleanupRef.current = null;
          }
          awaitingTapUnlockRef.current = false;
          autoPausedForUnlockRef.current = false;
          setIsAudioUnlockNeeded(false);
          triggerTapUnlockFnRef.current = null;
          lastUnlockGestureAtRef.current = Date.now();
          if (liveSessionGenRef.current !== myGen || manualStopRef.current) return;

          // User tap takes immediate priority over any background/in-flight recovery
          const myRecoveryGen = ++micRecoveryGenRef.current;
          recoveringMicRef.current = true;
          syncDiagnosticsState(true);

          // Synchronously create or wake the AudioContext inside this real user gesture so
          // iOS Safari / Standalone PWA / Android Chrome immediately unlocks AVAudioSession.
          let activeCtx = liveAudioCtxRef.current;
          const activeState = activeCtx?.state;
          if (
            !activeCtx ||
            activeState === 'closed' ||
            activeState === 'interrupted'
          ) {
            // Reset capture pipeline before closing stale AudioContext so startMicPipeline
            // always re-attaches fresh capture nodes onto freshCtx (never orphaned on closed ctx).
            stopLiveMicCaptureOnly(false);
            stopAllLiveOutputAudio(0);
            closeLiveAudioContextNow();
            const freshCtx = new AudioCtx();
            liveAudioCtxRef.current = freshCtx;
            liveOutputBusRef.current = createConfiguredOutputBus(freshCtx);
            attachAudioContextStateListener(freshCtx);
            nextStartTimeRef.current = freshCtx.currentTime;
            activeCtx = freshCtx;
          }

          playSilentAudioUnlockProbe(activeCtx);

          const finishGestureRecovery = async () => {
            try {
              if (!activeCtx) return;
              if (shouldResumeAudioContextState(activeCtx.state)) {
                await resumeAudioContextBounded(activeCtx, 800);
              }
              if (
                liveSessionGenRef.current !== myGen ||
                manualStopRef.current ||
                micRecoveryGenRef.current !== myRecoveryGen
              ) {
                return;
              }
              if (activeCtx.state !== 'running') {
                // Never fake 'listening' or attach worklet onto a still-suspended AudioContext
                armNextTapAudioUnlock();
                return;
              }
              healthMonitorRef.current.markAudioRecoveryAttempted(Date.now());

              // Ensure mic stream is alive & unmuted (inside gesture, getUserMedia succeeds on iOS/Android)
              const currentTracks = streamRef.current?.getAudioTracks() ?? [];
              if (!hasLiveUnmutedAudioTrack(currentTracks)) {
                try {
                  stopLiveMicCaptureOnly(true);
                  const freshStream = await acquireHealthyMicStream();
                  if (
                    liveSessionGenRef.current !== myGen ||
                    manualStopRef.current ||
                    micRecoveryGenRef.current !== myRecoveryGen
                  ) {
                    freshStream.getTracks().forEach((t) => t.stop());
                    return;
                  }
                  streamRef.current = freshStream;
                  attachTrackRecoveryListeners(freshStream);
                  refreshTrackDiagnostics(freshStream, activeCtx, false);
                } catch {
                  // Re-arm so the next tap retries mic acquisition cleanly
                  if (
                    liveSessionGenRef.current === myGen &&
                    !manualStopRef.current &&
                    micRecoveryGenRef.current === myRecoveryGen
                  ) {
                    armNextTapAudioUnlock();
                  }
                  return;
                }
              } else {
                refreshTrackDiagnostics(streamRef.current, activeCtx, false);
              }

              if (!micPipelineActiveRef.current) {
                startMicPipeline();
              }

              // Ensure WebSocket is also open or reconnecting cleanly
              const currentWs = wsRef.current;
              if (
                !currentWs ||
                currentWs.readyState === WebSocket.CLOSING ||
                currentWs.readyState === WebSocket.CLOSED
              ) {
                reconnectAttemptsRef.current = 0;
                sessionHandleRef.current = null;
                reconnectFnRef.current?.(myGen, 60, true, false);
              } else if (
                liveReadyRef.current &&
                !finishingTurnRef.current &&
                micCaptureReadyRef.current
              ) {
                setLiveState(
                  activeLiveSourcesRef.current.size > 0
                    ? 'speaking'
                    : liveMutedRef.current
                    ? 'muted'
                    : 'listening'
                );
              }
            } finally {
              if (micRecoveryGenRef.current === myRecoveryGen) {
                recoveringMicRef.current = false;
                syncDiagnosticsState(true);
              }
            }
          };

          void finishGestureRecovery();
        };
        audioUnlockCleanupRef.current = cleanup;
        triggerTapUnlockFnRef.current = onUnlockGesture;
        document.addEventListener('pointerdown', onUnlockGesture, {
          capture: true,
          once: true,
        });
        document.addEventListener('touchstart', onUnlockGesture, {
          capture: true,
          once: true,
        });
        document.addEventListener('keydown', onUnlockGesture, {
          capture: true,
          once: true,
        });
      };

      armTapUnlockFnRef.current = armNextTapAudioUnlock;
      attachAudioContextStateListener(activeLiveCtx);

      const checkAudioContextFrozen = async (
        targetCtx: AudioContext
      ): Promise<boolean> => {
        if (targetCtx.state !== 'running') return true;
        const t0 = targetCtx.currentTime;
        await new Promise<void>((resolve) => window.setTimeout(resolve, 120));
        if (liveSessionGenRef.current !== myGen || manualStopRef.current) {
          return false;
        }
        return targetCtx.state !== 'running' || targetCtx.currentTime <= t0;
      };

      const recoverAudioPipeline = async (
        forceReacquireMic = false,
        verifyAudioContext = false
      ) => {
        if (
          liveSessionGenRef.current !== myGen ||
          manualStopRef.current ||
          turnMode !== 'auto' ||
          recoveringMicRef.current
        ) {
          return;
        }
        if (
          !forceReacquireMic &&
          awaitingTapUnlockRef.current &&
          liveAudioCtxRef.current?.state !== 'running'
        ) {
          // Avoid re-acquiring mic and recreating AudioContext every 8s while waiting for tap unlock
          return;
        }
        const myRecoveryGen = ++micRecoveryGenRef.current;
        recoveringMicRef.current = true;
        syncDiagnosticsState(true);
        healthMonitorRef.current.markAudioRecoveryAttempted(Date.now());
        try {
          let ctx = liveAudioCtxRef.current;
          if (ctx && shouldResumeAudioContextState(ctx.state)) {
            await resumeAudioContextBounded(ctx, 600);
          }
          if (
            liveSessionGenRef.current !== myGen ||
            manualStopRef.current ||
            micRecoveryGenRef.current !== myRecoveryGen
          ) {
            return;
          }

          // Detect closed, interrupted, suspended, or clock-frozen AudioContexts cleanly.
          const wasClockFrozen =
            ctx && ctx.state === 'running' && verifyAudioContext
              ? await checkAudioContextFrozen(ctx)
              : false;
          if (
            liveSessionGenRef.current !== myGen ||
            manualStopRef.current ||
            micRecoveryGenRef.current !== myRecoveryGen
          ) {
            return;
          }
          let ctxNeedsReplace =
            !ctx ||
            ctx.state === 'closed' ||
            (ctx.state as AudioContextState | 'interrupted') === 'interrupted' ||
            ctx.state === 'suspended' ||
            wasClockFrozen;

          const activeTracks = streamRef.current?.getAudioTracks() ?? [];
          const hasLiveTrack = hasLiveUnmutedAudioTrack(activeTracks);
          const needsMicReacquire = !hasLiveTrack || forceReacquireMic;

          // Decouple mic acquisition from AudioContext recovery: NEVER destroy healthy
          // live mic tracks just because the AudioContext is suspended/interrupted on wake.
          if (needsMicReacquire) {
            stopLiveMicCaptureOnly(true);
            const freshStream = await acquireHealthyMicStream();
            if (
              liveSessionGenRef.current !== myGen ||
              manualStopRef.current ||
              micRecoveryGenRef.current !== myRecoveryGen
            ) {
              freshStream.getTracks().forEach((t) => t.stop());
              return;
            }
            streamRef.current = freshStream;
            attachTrackRecoveryListeners(freshStream);
            refreshTrackDiagnostics(freshStream, ctx, false);

            // Re-check whether the existing gesture-unlocked AudioContext revives now that
            // AVAudioSession is active again before replacing it.
            if (ctx && ctx.state !== 'closed') {
              if (ctx.state !== 'running') {
                await resumeAudioContextBounded(ctx, 600);
              }
              if (
                liveSessionGenRef.current !== myGen ||
                manualStopRef.current ||
                micRecoveryGenRef.current !== myRecoveryGen
              ) {
                return;
              }
              if (ctx.state === 'running') {
                ctxNeedsReplace = verifyAudioContext
                  ? await checkAudioContextFrozen(ctx)
                  : false;
                if (
                  liveSessionGenRef.current !== myGen ||
                  manualStopRef.current ||
                  micRecoveryGenRef.current !== myRecoveryGen
                ) {
                  return;
                }
              }
            }
          }

          if (ctxNeedsReplace) {
            // If the context is only autoplay-suspended (not closed/interrupted/frozen) and
            // tracks are still healthy, arm tap-unlock without destroying the live stream.
            if (
              !needsMicReacquire &&
              ctx &&
              ctx.state === 'suspended' &&
              !wasClockFrozen
            ) {
              armNextTapAudioUnlock();
              return;
            }

            // Preserve any healthy live MediaStream while replacing the closed/interrupted/frozen context.
            disconnectMicCaptureNodesOnly();
            stopAllLiveOutputAudio(0);
            closeLiveAudioContextNow();
            const freshCtx = new AudioCtx();
            liveAudioCtxRef.current = freshCtx;
            liveOutputBusRef.current = createConfiguredOutputBus(freshCtx);
            attachAudioContextStateListener(freshCtx);
            await resumeAudioContextBounded(freshCtx, 600);
            if (
              liveSessionGenRef.current !== myGen ||
              manualStopRef.current ||
              micRecoveryGenRef.current !== myRecoveryGen
            ) {
              return;
            }
            nextStartTimeRef.current = freshCtx.currentTime;
            ctx = freshCtx;
            refreshTrackDiagnostics(streamRef.current, freshCtx, false);
          }

          if (ctx && ctx.state === 'running') {
            clearNextTapAudioUnlock();
            disconnectMicCaptureNodesOnly();
            startMicPipeline();
          } else {
            // Defer capture attachment until a user gesture resumes the suspended context
            // so we never fake 'listening' or falsely downgrade to ScriptProcessorNode.
            armNextTapAudioUnlock();
          }
        } catch {
          // On iOS/Android standalone PWAs, non-gesture getUserMedia on wake frequently rejects.
          // Always arm tap-to-unlock so the user's first tap cleanly restores mic + AudioContext + WS.
          if (
            liveSessionGenRef.current === myGen &&
            !manualStopRef.current &&
            micRecoveryGenRef.current === myRecoveryGen
          ) {
            armNextTapAudioUnlock();
          }
        } finally {
          if (micRecoveryGenRef.current === myRecoveryGen) {
            recoveringMicRef.current = false;
            syncDiagnosticsState(true);
          }
        }
      };

      const attachTrackRecoveryListeners = (mediaStream: MediaStream) => {
        if (turnMode !== 'auto') return;
        for (const track of mediaStream.getAudioTracks()) {
          track.onended = () => {
            if (liveSessionGenRef.current === myGen && !manualStopRef.current) {
              recoverAudioPipeline(true).catch(() => {});
            }
          };
          track.onunmute = () => {
            if (
              liveSessionGenRef.current === myGen &&
              !manualStopRef.current &&
              liveAudioCtxRef.current &&
              shouldResumeAudioContextState(liveAudioCtxRef.current.state)
            ) {
              liveAudioCtxRef.current.resume().catch(() => {});
            }
          };
        }
      };

      const completeDeferredManualFinish = () => {
        if (liveSessionGenRef.current !== myGen) return;
        drainingManualReleaseRef.current = false;
        const pendingResampler = resamplerRef.current;
        stopLiveMicCaptureOnly(!liveReadyRef.current);
        if (!pendingFinishAfterReadyRef.current) return;

        const activeWs = wsRef.current;
        if (
          liveReadyRef.current &&
          activeWs &&
          activeWs.readyState === WebSocket.OPEN
        ) {
          pendingFinishAfterReadyRef.current = false;
          const remainingFrames = manualPreReadyBufferRef.current.drain();
          if (remainingFrames.length > 0) {
            if (sentAudioFramesInTurnRef.current === 0) {
              safeWsSend(activeWs, JSON.stringify({ type: 'activityStart' }));
            }
            for (const frame of remainingFrames) {
              if (sendLiveAudioFrame(activeWs, frame)) {
                sentAudioFramesInTurnRef.current += 1;
              }
            }
          }
          flushPendingResamplerSamples(pendingResampler, true);
          if (sentAudioFramesInTurnRef.current === 0) {
            const cb = onUpdateRef.current;
            const inputAudioBase64 = getCapturedManualInputWavBase64();
            stopLiveStream();
            cb?.({
              turnComplete: true,
              inputAudioBase64,
              inputAudioMimeType: inputAudioBase64 ? 'audio/wav' : undefined,
            });
            return;
          }
          activityEndSentRef.current = true;
          safeWsSend(activeWs, JSON.stringify({ type: 'activityEnd' }));
          finishStartedAtRef.current = Date.now();
          armFinishStallTimer(myGen, false);
        } else if (
          !activeWs ||
          (activeWs.readyState !== WebSocket.OPEN &&
            activeWs.readyState !== WebSocket.CONNECTING)
        ) {
          flushPendingResamplerSamples(pendingResampler, false);
          pendingFinishAfterReadyRef.current = false;
          const cb = onUpdateRef.current;
          const inputAudioBase64 = getCapturedManualInputWavBase64();
          stopLiveStream();
          cb?.({
            turnComplete: true,
            inputAudioBase64,
            inputAudioMimeType: inputAudioBase64 ? 'audio/wav' : undefined,
          });
        } else {
          flushPendingResamplerSamples(pendingResampler, false);
        }
      };

      const isBargeInEnabled = (): boolean =>
        serverDevOverridesRef.current.bargeInEnabled ??
        params.devConfig?.bargeInEnabled ??
        DEFAULT_SERVER_DEV_CONFIG.bargeInEnabled;

      const performConfirmedBargeIn = (bargeInTurnId?: number) => {
        const playingTurnId = activePlaybackTurnIdRef.current;
        if (playingTurnId !== null && playingTurnId !== bargeInTurnId) {
          cancelledPlaybackTurnIdsRef.current.add(playingTurnId);
          liveTurnAudioChunksRef.current.delete(playingTurnId);
        }
        for (const turnKey of activeSourcesByTurnRef.current.keys()) {
          if (turnKey > 0 && turnKey !== bargeInTurnId) {
            cancelledPlaybackTurnIdsRef.current.add(turnKey);
            liveTurnAudioChunksRef.current.delete(turnKey);
          }
        }
        while (cancelledPlaybackTurnIdsRef.current.size > 32) {
          const oldest = cancelledPlaybackTurnIdsRef.current.values().next().value;
          if (oldest === undefined) break;
          cancelledPlaybackTurnIdsRef.current.delete(oldest);
        }
        // Smoothly fade local TTS out over 25ms with zero echo-shield hold so user's
        // confirmed barge-in speech continues uninterrupted into ASR.
        stopAllLiveOutputAudio(0, true);
        const activeWs = wsRef.current;
        if (
          activeWs &&
          activeWs.readyState === WebSocket.OPEN &&
          liveReadyRef.current
        ) {
          safeWsSend(
            activeWs,
            JSON.stringify(
              playingTurnId && playingTurnId > 0
                ? { type: 'cancelPlayback', turnId: playingTurnId }
                : { type: 'cancelPlayback' }
            )
          );
        }
        if (liveReadyRef.current && !finishingTurnRef.current) {
          setLiveState(
            liveMutedRef.current || autoPausedForUnlockRef.current
              ? 'muted'
              : 'listening'
          );
        }
      };

      const refreshTrackDiagnostics = (
        mediaStream: MediaStream | null,
        ctx: AudioContext | null,
        fromDeviceChange: boolean
      ) => {
        if (liveSessionGenRef.current !== myGen || manualStopRef.current) return;
        const now = Date.now();
        const prevDiag = trackDiagnosticsRef.current;
        const diag = inspectAudioTrackDiagnostics(mediaStream, ctx);

        const hardwareChanged =
          fromDeviceChange ||
          !prevDiag ||
          prevDiag.aecStatus !== diag.aecStatus ||
          prevDiag.sampleRateHz !== diag.sampleRateHz ||
          prevDiag.isBluetoothLabel !== diag.isBluetoothLabel;

        if (hardwareChanged) {
          narrowbandDetectorRef.current.reset();
          // A route/AEC change invalidates a prior runtime echo-leak latch; retry
          // full-duplex instead of staying stuck half-duplex for the whole session.
          runtimeEchoLeakUntilRef.current = 0;
          runtimeEchoLeakTriggerCountRef.current = 0;
          lastRuntimeEchoLeakTriggerAtRef.current = 0;
          if (fromDeviceChange) {
            emittedTrackHealthCodesRef.current.delete('aec_off');
            emittedTrackHealthCodesRef.current.delete('narrowband_bt');
          }
        } else if (
          prevDiag?.narrowbandDetected &&
          prevDiag.isBluetoothLabel &&
          !diag.narrowbandDetected
        ) {
          diag.narrowbandDetected = true;
        }

        trackDiagnosticsRef.current = diag;
        if (diag.isBluetoothLabel) {
          simultaneousEchoHoldUntilRef.current = 0;
        }
        syncLiveOutputBusConfig();

        if (
          diag.aecStatus === 'off' &&
          !emittedTrackHealthCodesRef.current.has('aec_off')
        ) {
          emittedTrackHealthCodesRef.current.add('aec_off');
          emitHealthEvent(
            {
              code: 'aec_off',
              severity: 'warn',
              message:
                'Hardware echo cancellation is off; switched to half-duplex echo shield.',
              atMs: now,
            },
            now
          );
        }

        const isHardwareNarrowband =
          diag.sampleRateHz > 0 && diag.sampleRateHz <= 8500;
        const shouldEmitNarrowband =
          (diag.isBluetoothLabel && diag.narrowbandDetected) ||
          isHardwareNarrowband;
        if (
          shouldEmitNarrowband &&
          !emittedTrackHealthCodesRef.current.has('narrowband_bt')
        ) {
          emittedTrackHealthCodesRef.current.add('narrowband_bt');
          emitHealthEvent(
            {
              code: 'narrowband_bt',
              severity: 'info',
              message: diag.isBluetoothLabel
                ? 'Bluetooth headset narrowband (8 kHz) mic detected; streaming natively without upsampling.'
                : 'Low-bandwidth (8 kHz) mic detected; clarity may be limited.',
              detail:
                diag.sampleRateHz > 0
                  ? `native-${diag.sampleRateHz}hz`
                  : 'narrowband',
              atMs: now,
            },
            now
          );
        }

        const effectiveSampleRate =
          diag.sampleRateHz > 0 ? diag.sampleRateHz : (ctx?.sampleRate ?? 16000);
        const desiredTargetRate =
          resolveEffectiveCaptureSampleRate(effectiveSampleRate);
        let nextTargetRate: 8000 | 16000 = desiredTargetRate;

        const hasWsMismatch =
          Boolean(wsRef.current) &&
          wsInputSampleRateRef.current !== desiredTargetRate;
        let shouldReopenWs = false;
        let shouldReconnectAutoWs = false;

        if (hasWsMismatch) {
          if (finishingTurnRef.current) {
            nextTargetRate = wsInputSampleRateRef.current;
          } else if (turnMode === 'manual') {
            const hasCapturedOrSentManualAudio =
              sentAudioFramesInTurnRef.current > 0 ||
              manualPreReadyBufferRef.current.length > 0 ||
              manualInputPcmBufferRef.current.length > 0;
            if (!hasCapturedOrSentManualAudio) {
              // No manual turn audio has been captured or sent yet (e.g. getUserMedia
              // resolved with an 8 kHz BT track after the parallel WS already opened/readied
              // at 16 kHz) — cleanly reopen the WS at the native track rate.
              shouldReopenWs = true;
            } else {
              // Audio already captured/streamed at the existing WS sample rate — keep
              // capture rate aligned so we never stream 8 kHz PCM into a 16 kHz socket.
              nextTargetRate = wsInputSampleRateRef.current;
            }
          } else if (!liveReadyRef.current) {
            shouldReopenWs = true;
          } else {
            shouldReconnectAutoWs = true;
          }
        } else if (
          !wsRef.current &&
          turnMode === 'manual' &&
          manualInputPcmBufferRef.current.length > 0
        ) {
          nextTargetRate = targetCaptureSampleRateRef.current;
        }

        const rateChanged = targetCaptureSampleRateRef.current !== nextTargetRate;
        targetCaptureSampleRateRef.current = nextTargetRate;

        if (rateChanged && resamplerRef.current && ctx) {
          resamplerRef.current.reset(ctx.sampleRate, nextTargetRate);
        }
        if (rateChanged || shouldReopenWs || shouldReconnectAutoWs) {
          // Never mix old-rate pre-roll/pre-ready PCM with a new-rate socket.
          speechGateRef.current.reset();
          preReadyQueueRef.current = [];
          preReadyQueueBytesRef.current = 0;
          manualPreReadyBufferRef.current.clear();
          if (rateChanged) {
            manualInputPcmBufferRef.current.clear();
          }
        }

        if (shouldReopenWs) {
          openLiveWebSocket(false);
        } else if (shouldReconnectAutoWs) {
          sessionHandleRef.current = null;
          reconnectFnRef.current?.(myGen, 40, true, false);
        }

        maybeSendAmbientUpdate(now, true);
        syncDiagnosticsState(true, now);
      };

      const openLiveWebSocket = (isReconnect: boolean) => {
        if (liveSessionGenRef.current !== myGen || manualStopRef.current) return;

        if (heartbeatRef.current !== null) {
          window.clearInterval(heartbeatRef.current);
          heartbeatRef.current = null;
        }
        if (readyStableTimerRef.current !== null) {
          window.clearTimeout(readyStableTimerRef.current);
          readyStableTimerRef.current = null;
        }
        gateClosedSinceRef.current = 0;
        if (wsRef.current) {
          wsRef.current.onopen = null;
          wsRef.current.onclose = null;
          wsRef.current.onerror = null;
          wsRef.current.onmessage = null;
          try {
            wsRef.current.close();
          } catch {
            // Ignore close errors on replaced socket
          }
          wsRef.current = null;
        }

        liveReadyRef.current = false;
        sentAudioFramesInTurnRef.current = 0;
        respondingTurnIdsRef.current.clear();
        audioProducedTurnIdsRef.current.clear();
        modelRespondingRef.current = false;
        modelRespondingAtRef.current = 0;
        turnProducedAudioRef.current = false;
        turnBufferRef.current.clear();
        turnInputElapsedByIdRef.current.clear();
        turnInputLastAtByIdRef.current.clear();
        turnFirstOutputRecordedRef.current.clear();
        turnFirstAudioRecordedRef.current.clear();
        lastPingSentAtRef.current = 0;
        liveTurnAudioChunksRef.current.clear();
        suppressedTurnIdsRef.current.clear();
        cancelledPlaybackTurnIdsRef.current.clear();
        turnCompleteReceivedTurnIdsRef.current.clear();
        playbackEndedSentTurnIdsRef.current.clear();
        activePlaybackTurnIdRef.current = null;
        sessionLiveModelRef.current = parseLiveModel(params.liveModel);
        lastSpokenOutputTextRef.current = '';
        lastSpeechEndedAtRef.current = 0;
        runtimeEchoLeakUntilRef.current = 0;
        runtimeEchoLeakTriggerCountRef.current = 0;
        simultaneousEchoHoldUntilRef.current = 0;
        lastRuntimeEchoLeakTriggerAtRef.current = 0;
        speechGateRef.current.reset();
        // Soniox diarization restarts speaker IDs from "1" on each new STT socket, so
        // never carry stale speaker overrides across a WebSocket reconnect/reopen.
        gatheringSpeakerUpdatesRef.current.clear();

        if (isReconnect) {
          const reconnectNow = Date.now();
          reconnectingFlagRef.current = true;
          // The replacement server session has no echo-tracking entries for audio still
          // playing from the old session, so stop it and start the new socket clean.
          stopAllLiveOutputAudio(0);
          resetLiveOutputDuck();
          echoShieldRef.current.reset();
          forcedHoldUntilRef.current = 0;
          livePlaybackEndedAtRef.current = 0;
          healthMonitorRef.current.resetSession(reconnectNow);
          setLiveState('reconnecting');
          onUpdateRef.current?.({ reconnecting: true });
        }

        if (!isReconnect || !speechGateRef.current.isGateOpen()) {
          sessionHandleRef.current = null;
        }

        const voiceOutputMutedAtOpen = voiceOutputMutedRef.current;
        const toneAtOpen = liveToneRef.current;
        const enGenderAtOpen = liveEnGenderRef.current;
        const thGenderAtOpen = liveThGenderRef.current;
        const ambientNoisyAtOpen = speechProcessorRef.current.isNoisyEnvironment();
        const inputSampleRateAtOpen = targetCaptureSampleRateRef.current;
        const scenePresetAtOpen = liveScenePresetRef.current;
        const sessionGlossaryAtOpen = liveSessionGlossaryRef.current;
        const pausePacingAtOpen = livePausePacingRef.current;
        const simultaneousSpeechAtOpen = liveSimultaneousSpeechRef.current;
        const speakerMemoryAtOpen = liveSpeakerMemoryRef.current;
        const devConfigAtOpen =
          !isReconnect && params.devConfig && Object.keys(params.devConfig).length > 0
            ? { ...params.devConfig, ...serverDevOverridesRef.current }
            : serverDevOverridesRef.current;
        wsInputSampleRateRef.current = inputSampleRateAtOpen;
        lastSentAmbientNoisyRef.current = ambientNoisyAtOpen;
        lastSentAecActiveRef.current = null;
        lastSentOutputIsolatedRef.current = null;
        lastAmbientUpdateSentAtRef.current = 0;
        const wsUrl = buildLiveWebSocketUrl({
          params: {
            ...params,
            enSpeakerGender: enGenderAtOpen,
            thSpeakerGender: thGenderAtOpen,
          },
          turnMode,
          tone: toneAtOpen,
          ambientNoisy: ambientNoisyAtOpen,
          voiceOutputMuted: voiceOutputMutedAtOpen,
          inputSampleRate: inputSampleRateAtOpen,
          scenePreset: scenePresetAtOpen,
          pausePacing: pausePacingAtOpen,
          simultaneousSpeech: liveSimultaneousSpeechRef.current,
          gatheringMode: params.gatheringMode,
          gatheringAutoClone: params.gatheringAutoClone,
        });
        const ws = new WebSocket(wsUrl);
        wsRef.current = ws;
        let socketReconnectScheduled = false;

        const scheduleAutoReconnect = (
          delayMs: number,
          countAttempt: boolean,
          force = false
        ) => {
          if (
            (!force && socketReconnectScheduled) ||
            turnMode !== 'auto' ||
            manualStopRef.current ||
            liveSessionGenRef.current !== myGen
          ) {
            return socketReconnectScheduled;
          }
          if (
            !force &&
            shouldPauseAutoReconnectInBackground(
              typeof document !== 'undefined'
                ? document.visibilityState
                : undefined
            )
          ) {
            // Do not burn reconnect attempts while the OS has backgrounded/suspended the app.
            // Detach the dead socket and wait for foreground wake to reconnect cleanly.
            wasBackgroundedDuringAutoRef.current = true;
            socketReconnectScheduled = true;
            reconnectingFlagRef.current = true;
            liveReadyRef.current = false;
            gatheringSpeakerUpdatesRef.current.clear();
            if (connectTimeoutRef.current !== null) {
              window.clearTimeout(connectTimeoutRef.current);
              connectTimeoutRef.current = null;
            }
            if (heartbeatRef.current !== null) {
              window.clearInterval(heartbeatRef.current);
              heartbeatRef.current = null;
            }
            if (readyStableTimerRef.current !== null) {
              window.clearTimeout(readyStableTimerRef.current);
              readyStableTimerRef.current = null;
            }
            if (reconnectTimerRef.current !== null) {
              window.clearTimeout(reconnectTimerRef.current);
              reconnectTimerRef.current = null;
            }
            if (wsRef.current === ws) {
              ws.onopen = null;
              ws.onclose = null;
              ws.onerror = null;
              ws.onmessage = null;
              try {
                ws.close();
              } catch {
                // Ignore close errors
              }
              wsRef.current = null;
            }
            setLiveState('reconnecting');
            onUpdateRef.current?.({ reconnecting: true });
            return true;
          }
          if (countAttempt) {
            if (reconnectAttemptsRef.current >= AUTO_RECONNECT_MAX_ATTEMPTS) {
              return false;
            }
            reconnectAttemptsRef.current += 1;
          }
          socketReconnectScheduled = true;
          reconnectingFlagRef.current = true;
          liveReadyRef.current = false;
          gatheringSpeakerUpdatesRef.current.clear();
          if (connectTimeoutRef.current !== null) {
            window.clearTimeout(connectTimeoutRef.current);
            connectTimeoutRef.current = null;
          }
          if (heartbeatRef.current !== null) {
            window.clearInterval(heartbeatRef.current);
            heartbeatRef.current = null;
          }
          if (readyStableTimerRef.current !== null) {
            window.clearTimeout(readyStableTimerRef.current);
            readyStableTimerRef.current = null;
          }
          // Immediately detach and close the superseded socket so late `ready`/error frames
          // cannot collide with the pending reconnect timer during backoff.
          if (wsRef.current === ws) {
            ws.onopen = null;
            ws.onclose = null;
            ws.onerror = null;
            ws.onmessage = null;
            try {
              ws.close();
            } catch {
              // Ignore close errors
            }
            wsRef.current = null;
          }
          if (reconnectTimerRef.current !== null) {
            window.clearTimeout(reconnectTimerRef.current);
          }
          setLiveState('reconnecting');
          onUpdateRef.current?.({ reconnecting: true });
          reconnectTimerRef.current = window.setTimeout(() => {
            reconnectTimerRef.current = null;
            if (liveSessionGenRef.current === myGen && !manualStopRef.current) {
              openLiveWebSocket(true);
            }
          }, delayMs);
          return true;
        };

        reconnectFnRef.current = (
          gen: number,
          delayMs: number,
          force = false,
          countAttempt = false
        ): boolean => {
          if (gen === myGen) {
            return scheduleAutoReconnect(delayMs, countAttempt, force);
          }
          return false;
        };

        const detachFailedWsForLocalManualCapture = () => {
          if (connectTimeoutRef.current !== null) {
            window.clearTimeout(connectTimeoutRef.current);
            connectTimeoutRef.current = null;
          }
          if (heartbeatRef.current !== null) {
            window.clearInterval(heartbeatRef.current);
            heartbeatRef.current = null;
          }
          if (readyStableTimerRef.current !== null) {
            window.clearTimeout(readyStableTimerRef.current);
            readyStableTimerRef.current = null;
          }
          if (wsRef.current === ws) {
            ws.onopen = null;
            ws.onclose = null;
            ws.onerror = null;
            ws.onmessage = null;
            try {
              ws.close();
            } catch {
              // Ignore close errors
            }
            wsRef.current = null;
          }
          detachFailedWsFnRef.current = null;
          liveReadyRef.current = false;
          preReadyQueueRef.current = [];
          preReadyQueueBytesRef.current = 0;
          manualPreReadyBufferRef.current.clear();
          if (!finishingTurnRef.current && micCaptureReadyRef.current) {
            setLiveState(liveMutedRef.current ? 'muted' : 'listening');
          }
        };
        detachFailedWsFnRef.current = detachFailedWsForLocalManualCapture;

        if (connectTimeoutRef.current !== null) {
          window.clearTimeout(connectTimeoutRef.current);
        }
        connectTimeoutRef.current = window.setTimeout(() => {
          connectTimeoutRef.current = null;
          if (
            liveSessionGenRef.current !== myGen ||
            wsRef.current !== ws ||
            liveReadyRef.current
          ) {
            return;
          }
          if (turnMode === 'auto' && !manualStopRef.current) {
            sessionHandleRef.current = null;
            const backoff = computeAutoReconnectBackoffMs(
              reconnectAttemptsRef.current
            );
            if (scheduleAutoReconnect(backoff, true)) {
              return;
            }
          }
          if (
            shouldSwitchManualTurnToLocalCapture({
              turnMode,
              manualStop: manualStopRef.current,
              finishingTurn: finishingTurnRef.current,
              micPipelineActive:
                micPipelineActiveRef.current || isStartingMicRef.current,
            })
          ) {
            detachFailedWsForLocalManualCapture();
            return;
          }
          const cb = onUpdateRef.current;
          const inputAudioBase64 =
            turnMode === 'manual' ? getCapturedManualInputWavBase64() : undefined;
          stopLiveStream();
          cb?.({
            error: 'Live voice connection timed out. Please tap to try again.',
            inputAudioBase64,
            inputAudioMimeType: inputAudioBase64 ? 'audio/wav' : undefined,
          });
        }, 12000);

        ws.onopen = () => {
          if (liveSessionGenRef.current !== myGen || wsRef.current !== ws) return;
          const initNames = params.getSpeakerNames?.();
          const initContext = sanitizeContextSeedTurns(
            params.getRecentContext?.() ?? params.recentContext
          );
          const initMemory = memoryUpdatedMidSessionRef.current
            ? liveSpeakerMemoryRef.current
            : (params.getSpeakerMemory?.() ??
                liveSpeakerMemoryRef.current ??
                params.speakerMemory);
          const initScenePreset = liveScenePresetRef.current;
          const initSessionGlossary = liveSessionGlossaryRef.current;
          const initPausePacing = livePausePacingRef.current;
          const initDevConfig =
            Object.keys(serverDevOverridesRef.current).length > 0
              ? serverDevOverridesRef.current
              : devConfigAtOpen;
          const hasDevConfig =
            initDevConfig !== undefined &&
            Object.keys(initDevConfig).length > 0;
          safeWsSend(
            ws,
            JSON.stringify({
              type: 'sessionInit',
              enSpeakerName: initNames?.enSpeakerName ?? params.enSpeakerName,
              thSpeakerName: initNames?.thSpeakerName ?? params.thSpeakerName,
              ...(initMemory ? { speakerMemory: initMemory } : {}),
              ...(initContext.length > 0 ? { recentContext: initContext } : {}),
              ...(initScenePreset ? { scenePreset: initScenePreset } : {}),
              ...(initSessionGlossary !== undefined
                ? { sessionGlossary: initSessionGlossary }
                : {}),
              ...(initPausePacing ? { pausePacing: initPausePacing } : {}),
              simultaneousSpeech: liveSimultaneousSpeechRef.current,
              ...(hasDevConfig ? { devConfig: initDevConfig } : {}),
            })
          );
          heartbeatRef.current = window.setInterval(() => {
            const pingNow = Date.now();
            if (safeWsSend(ws, JSON.stringify({ type: 'ping' }))) {
              lastPingSentAtRef.current = pingNow;
              healthMonitorRef.current.onPingSent(pingNow);
            }
          }, HEARTBEAT_INTERVAL_MS);
        };

        ws.onmessage = (event) => {
          if (liveSessionGenRef.current !== myGen || wsRef.current !== ws) return;
          try {
            const msg = JSON.parse(event.data);
            if (msg.type === 'pong') {
              const pongNow = Date.now();
              if (lastPingSentAtRef.current > 0) {
                wsRttMsRef.current = Math.max(
                  0,
                  pongNow - lastPingSentAtRef.current
                );
                lastPingSentAtRef.current = 0;
              }
              healthMonitorRef.current.onPongReceived(pongNow);
              syncDiagnosticsState(false, pongNow);
              return;
            }

            if (msg.type === 'devConfigAck') {
              pendingServerRestartKeysRef.current = Array.isArray(
                msg.pendingRestartKeys
              )
                ? msg.pendingRestartKeys.filter(
                    (k: unknown): k is string => typeof k === 'string'
                  )
                : [];
              syncDiagnosticsState(true, Date.now());
              return;
            }

            if (msg.type === 'devTelemetry') {
              const parsedTelemetry = parseLiveTurnTelemetry(msg.telemetry);
              if (parsedTelemetry) {
                latestTurnTelemetryRef.current = parsedTelemetry;
                syncDiagnosticsState(true, Date.now());
              }
              return;
            }

            if (
              msg.type === 'sessionHandle' &&
              typeof msg.handle === 'string' &&
              msg.resumable !== false
            ) {
              sessionHandleRef.current = msg.handle;
              return;
            }

            if (msg.type === 'ready') {
              if (socketReconnectScheduled) return;
              if (connectTimeoutRef.current !== null) {
                window.clearTimeout(connectTimeoutRef.current);
                connectTimeoutRef.current = null;
              }
              if (reconnectTimerRef.current !== null) {
                window.clearTimeout(reconnectTimerRef.current);
                reconnectTimerRef.current = null;
              }
              liveReadyRef.current = true;
              reconnectingFlagRef.current = false;
              pendingGoAwayReconnectRef.current = false;
              // Only reset reconnect attempt backoff once the socket stays healthy for 15s
              // (or completes a real turn), preventing 350ms hammering if a session dies right after ready.
              if (readyStableTimerRef.current !== null) {
                window.clearTimeout(readyStableTimerRef.current);
              }
              readyStableTimerRef.current = window.setTimeout(() => {
                readyStableTimerRef.current = null;
                if (liveSessionGenRef.current === myGen && liveReadyRef.current) {
                  reconnectAttemptsRef.current = 0;
                }
              }, 15_000);
              sessionModelRef.current =
                typeof msg.model === 'string' ? msg.model : '';
              const readyLiveModelRaw =
                typeof msg.liveModel === 'string' && msg.liveModel
                  ? msg.liveModel
                  : typeof msg.engine === 'string' && msg.engine
                  ? msg.engine
                  : params.liveModel;
              if (readyLiveModelRaw) {
                sessionLiveModelRef.current = parseLiveModel(readyLiveModelRaw);
              }
              sttBackendRef.current =
                typeof msg.liveStt === 'string'
                  ? msg.liveStt
                  : typeof msg.sttBackend === 'string'
                  ? msg.sttBackend
                  : null;
              sttRegionRef.current =
                msg.sttRegion === 'eu' || msg.sttRegion === 'global'
                  ? msg.sttRegion
                  : null;
              pendingServerRestartKeysRef.current = [];
              syncLiveOutputBusConfig();
              const readyNow = Date.now();
              healthMonitorRef.current.resetSession(readyNow);
              if (serverDevOverridesRef.current !== devConfigAtOpen) {
                safeWsSend(
                  ws,
                  JSON.stringify({
                    type: 'devConfigUpdate',
                    devConfig: serverDevOverridesRef.current,
                  })
                );
              }
              syncDiagnosticsState(true, readyNow);
              if (voiceOutputMutedRef.current !== voiceOutputMutedAtOpen) {
                safeWsSend(
                  ws,
                  JSON.stringify({
                    type: 'voiceOutputUpdate',
                    muted: voiceOutputMutedRef.current,
                  })
                );
              }
              if (liveToneRef.current !== toneAtOpen) {
                safeWsSend(
                  ws,
                  JSON.stringify({
                    type: 'toneUpdate',
                    tone: liveToneRef.current,
                  })
                );
              }
              if (
                liveEnGenderRef.current !== enGenderAtOpen ||
                liveThGenderRef.current !== thGenderAtOpen
              ) {
                safeWsSend(
                  ws,
                  JSON.stringify({
                    type: 'genderUpdate',
                    enSpeakerGender: liveEnGenderRef.current,
                    thSpeakerGender: liveThGenderRef.current,
                  })
                );
              }
              if (
                liveSpeakerMemoryRef.current !== speakerMemoryAtOpen ||
                liveSessionGlossaryRef.current !== sessionGlossaryAtOpen ||
                liveScenePresetRef.current !== scenePresetAtOpen ||
                livePausePacingRef.current !== pausePacingAtOpen ||
                liveSimultaneousSpeechRef.current !== simultaneousSpeechAtOpen
              ) {
                const memoryDelta: {
                  type: 'memoryUpdate';
                  speakerMemory?: SpeakerMemory;
                  sessionGlossary?: string;
                  scenePreset?: LiveScenePreset;
                  pausePacing?: LivePausePacing;
                  simultaneousSpeech?: boolean;
                } = { type: 'memoryUpdate' };
                if (
                  liveSpeakerMemoryRef.current !== speakerMemoryAtOpen &&
                  liveSpeakerMemoryRef.current !== undefined
                ) {
                  memoryDelta.speakerMemory = liveSpeakerMemoryRef.current;
                }
                if (
                  liveSessionGlossaryRef.current !== sessionGlossaryAtOpen &&
                  liveSessionGlossaryRef.current !== undefined
                ) {
                  memoryDelta.sessionGlossary = liveSessionGlossaryRef.current;
                }
                if (
                  liveScenePresetRef.current !== scenePresetAtOpen &&
                  liveScenePresetRef.current !== undefined
                ) {
                  memoryDelta.scenePreset = liveScenePresetRef.current;
                }
                if (
                  livePausePacingRef.current !== pausePacingAtOpen &&
                  livePausePacingRef.current !== undefined
                ) {
                  memoryDelta.pausePacing = livePausePacingRef.current;
                }
                if (
                  liveSimultaneousSpeechRef.current !== simultaneousSpeechAtOpen
                ) {
                  memoryDelta.simultaneousSpeech =
                    liveSimultaneousSpeechRef.current;
                }
                if (
                  memoryDelta.speakerMemory !== undefined ||
                  memoryDelta.sessionGlossary !== undefined ||
                  memoryDelta.scenePreset !== undefined ||
                  memoryDelta.pausePacing !== undefined ||
                  memoryDelta.simultaneousSpeech !== undefined
                ) {
                  safeWsSend(ws, JSON.stringify(memoryDelta));
                }
              }
              maybeSendAmbientUpdate(Date.now(), true);
              if (!isReconnect) {
                for (const storedUpdate of gatheringSpeakerUpdatesRef.current.values()) {
                  safeWsSend(
                    ws,
                    JSON.stringify({
                      type: 'gatheringSpeakerUpdate',
                      ...storedUpdate,
                    })
                  );
                }
              }

              if (turnMode === 'manual') {
                const queuedFrames = manualPreReadyBufferRef.current.drain();
                const readyAction = resolveManualReadyAction({
                  pendingFinishAfterReady: pendingFinishAfterReadyRef.current,
                  drainingOrStartingMic:
                    isStartingMicRef.current || drainingManualReleaseRef.current,
                  queuedFramesCount: queuedFrames.length,
                });

                if (readyAction === 'defer-until-drain') {
                  if (queuedFrames.length > 0) {
                    safeWsSend(ws, JSON.stringify({ type: 'activityStart' }));
                    for (const frame of queuedFrames) {
                      if (sendLiveAudioFrame(ws, frame)) {
                        sentAudioFramesInTurnRef.current += 1;
                      }
                    }
                  }
                } else if (readyAction === 'finish-empty') {
                  pendingFinishAfterReadyRef.current = false;
                  const cb = onUpdateRef.current;
                  const inputAudioBase64 = getCapturedManualInputWavBase64();
                  stopLiveStream();
                  cb?.({
                    turnComplete: true,
                    inputAudioBase64,
                    inputAudioMimeType: inputAudioBase64 ? 'audio/wav' : undefined,
                  });
                  return;
                } else if (readyAction === 'finish-now') {
                  pendingFinishAfterReadyRef.current = false;
                  const pendingResampler = resamplerRef.current;
                  stopLiveMicCaptureOnly(true);
                  safeWsSend(ws, JSON.stringify({ type: 'activityStart' }));
                  for (const frame of queuedFrames) {
                    if (sendLiveAudioFrame(ws, frame)) {
                      sentAudioFramesInTurnRef.current += 1;
                    }
                  }
                  flushPendingResamplerSamples(pendingResampler, true);
                  activityEndSentRef.current = true;
                  safeWsSend(ws, JSON.stringify({ type: 'activityEnd' }));
                  finishStartedAtRef.current = Date.now();
                  armFinishStallTimer(myGen, false);
                  onUpdateRef.current?.({ ready: true });
                  return;
                } else {
                  safeWsSend(ws, JSON.stringify({ type: 'activityStart' }));
                  for (const frame of queuedFrames) {
                    if (sendLiveAudioFrame(ws, frame)) {
                      sentAudioFramesInTurnRef.current += 1;
                    }
                  }
                }
              } else {
                if (pendingFinishAfterReadyRef.current) {
                  pendingFinishAfterReadyRef.current = false;
                  const cb = onUpdateRef.current;
                  stopLiveStream();
                  cb?.({ turnComplete: true });
                  return;
                }
                if (
                  shouldAttachMicOnLiveReady({
                    turnMode,
                    awaitingTapUnlock: awaitingTapUnlockRef.current,
                    audioContextState: liveAudioCtxRef.current?.state ?? null,
                  })
                ) {
                  startMicPipeline();
                } else {
                  // Keep tap-unlock armed instead of attaching a worklet to a suspended context
                  armNextTapAudioUnlock();
                }
                const flushNow = Date.now();
                const queuedFrames = preReadyQueueRef.current;
                preReadyQueueRef.current = [];
                preReadyQueueBytesRef.current = 0;
                for (const queued of queuedFrames) {
                  if (flushNow - queued.at > AUTO_PRE_READY_MAX_AGE_MS) {
                    continue;
                  }
                  if (ws.bufferedAmount > LIVE_AUDIO_WS_BUFFERED_HIGH_WATER_BYTES) {
                    break;
                  }
                  if (sendLiveAudioFrame(ws, queued.audio)) {
                    sentAudioFramesInTurnRef.current += 1;
                  }
                }
              }

              if (!finishingTurnRef.current && micCaptureReadyRef.current) {
                setLiveState(
                  activeLiveSourcesRef.current.size > 0
                    ? 'speaking'
                    : liveMutedRef.current || autoPausedForUnlockRef.current
                    ? 'muted'
                    : 'listening'
                );
              }
              onUpdateRef.current?.({ ready: true });
              return;
            }

            const rawTurnId =
              typeof msg.turnId === 'number' && Number.isFinite(msg.turnId)
                ? msg.turnId
                : undefined;
            const msgTurnId = rawTurnId ?? 0;
            const isSonioxSession = sessionModelRef.current.startsWith('soniox-');
            const hasSentSpeechForAutoTurn = (): boolean =>
              speechGateRef.current.hasSentSpeechSinceTurnReset() ||
              (isSonioxSession
                ? speechGateRef.current.hasRecentSpeechActivity(Date.now(), 20000)
                : activeLiveSourcesRef.current.size > 0 &&
                  speechGateRef.current.hasRecentSpeechActivity(Date.now(), 2000));

            const shouldSuppressAutoTurnOutput = (turnId: number): boolean => {
              if (turnMode !== 'auto') return false;
              if (suppressedTurnIdsRef.current.has(turnId)) return true;
              const bufferedTurn = turnBufferRef.current.getTurn(turnId);
              const turnInput = bufferedTurn?.input ?? '';
              // Only suppress missing speech-gate activity when this turn had no accepted input transcript
              // (avoids killing a queued Turn N+1 whose ASR already succeeded before Turn N's turnComplete reset the gate).
              if (!turnInput.trim() && !hasSentSpeechForAutoTurn()) {
                suppressedTurnIdsRef.current.add(turnId);
                return true;
              }
              const elapsedMs = turnInputElapsedByIdRef.current.get(turnId) ?? 999999;
              // Full-duplex sessions filter speaker echo server-side (language- and
              // playback-timing-aware). Skipping the client heuristic here avoids dropping a
              // partner's real reply that repeats words, and never cuts other turns' playback.
              if (
                !isEffectiveFullDuplex() &&
                turnInput &&
                lastSpokenOutputTextRef.current &&
                isLikelyPlaybackEcho(
                  turnInput,
                  lastSpokenOutputTextRef.current,
                  elapsedMs
                )
              ) {
                suppressedTurnIdsRef.current.add(turnId);
                turnBufferRef.current.discardTurn(turnId);
                turnInputElapsedByIdRef.current.delete(turnId);
                liveTurnAudioChunksRef.current.delete(turnId);
                stopAllLiveOutputAudio(220);
                onUpdateRef.current?.({ interrupted: true, turnId });
                return true;
              }
              return false;
            };

            if (msg.type === 'bargeIn') {
              if (
                isBargeInEnabled() &&
                (activeLiveSourcesRef.current.size > 0 ||
                  activePlaybackTurnIdRef.current !== null ||
                  respondingTurnIdsRef.current.size > 0)
              ) {
                performConfirmedBargeIn(rawTurnId);
              }
              return;
            }

            if (msg.type === 'health') {
              const code = parseHealthEventCode(msg.code);
              if (!code) return;
              const healthNow = Date.now();
              const healthEvent: LiveHealthEvent = {
                code,
                severity: msg.severity === 'warn' ? 'warn' : 'info',
                ...(typeof msg.message === 'string' && msg.message
                  ? { message: msg.message }
                  : {}),
                ...(typeof msg.detail === 'string' && msg.detail
                  ? { detail: msg.detail }
                  : {}),
                atMs: healthNow,
              };
              if (code === 'echo_leak') {
                const priorTriggerAt = lastRuntimeEchoLeakTriggerAtRef.current;
                runtimeEchoLeakTriggerCountRef.current =
                  healthNow - priorTriggerAt < 120_000
                    ? Math.min(4, runtimeEchoLeakTriggerCountRef.current + 1)
                    : 1;
                lastRuntimeEchoLeakTriggerAtRef.current = healthNow;
                const triggerCount = runtimeEchoLeakTriggerCountRef.current;
                const cooldownMs =
                  triggerCount === 1
                    ? 45_000
                    : triggerCount === 2
                    ? 90_000
                    : 150_000;
                runtimeEchoLeakUntilRef.current = healthNow + cooldownMs;
                simultaneousEchoHoldUntilRef.current = healthNow + 45_000;
                if (runtimeEchoLeakRecoveryTimerRef.current !== null) {
                  clearTimeout(runtimeEchoLeakRecoveryTimerRef.current);
                }
                runtimeEchoLeakRecoveryTimerRef.current = setTimeout(() => {
                  runtimeEchoLeakRecoveryTimerRef.current = null;
                  if (healthNow + cooldownMs > Date.now()) return;
                  syncLiveOutputBusConfig();
                  maybeSendAmbientUpdate(Date.now(), true);
                }, cooldownMs);
                syncLiveOutputBusConfig();
                maybeSendAmbientUpdate(healthNow, true);
              } else if (code === 'rtf_shedding') {
                rtfSheddingUntilRef.current =
                  healthEvent.detail === 'recovered' ? 0 : healthNow + 15_000;
              } else if (code === 'queue_busy') {
                queueBusyUntilRef.current =
                  healthEvent.detail === 'recovered' ? 0 : healthNow + 8_000;
              } else if (code === 'asr_stall') {
                slowTranslationUntilRef.current = healthNow + 8_000;
              }
              emitHealthEvent(healthEvent, healthNow);
              return;
            }

            if (msg.type === 'gatheringSpeaker') {
              const gatheringSpeaker = parseGatheringSpeakerProfile(msg.speaker);
              if (gatheringSpeaker) {
                onUpdateRef.current?.({ gatheringSpeaker });
              }
              return;
            }

            if (msg.type === 'turnProgress') {
              const progressNow = Date.now();
              healthMonitorRef.current.onServerTurnProgress(progressNow, msgTurnId);
              turnBufferRef.current.touchTurn(msgTurnId, progressNow);
              if (finishingTurnRef.current && !finishTurnDoneRef.current) {
                armFinishStallTimer(myGen);
              }
              onUpdateRef.current?.({ turnProgress: true, turnId: msgTurnId });
              return;
            }

            const msgSourceLang = parseLiveLanguageCode(msg.sourceLang);
            const msgTargetLang = parseLiveLanguageCode(msg.targetLang);
            const msgLangFields =
              msgSourceLang && msgTargetLang
                ? { sourceLang: msgSourceLang, targetLang: msgTargetLang }
                : {};

            if (msg.type === 'inputTranscript') {
              const hasTextField = typeof msg.text === 'string';
              const transcriptText = hasTextField ? msg.text : '';
              const avgConfidence = parseOptionalFiniteNumber(msg.avgConfidence);
              const uncertainSpans = parseUncertainSpans(msg.uncertainSpans);
              const speakingRateWpm = parseOptionalFiniteNumber(msg.speakingRateWpm);
              const speakerMeta = parseGatheringTurnSpeakerMeta(msg);
              const hasSpeakerMeta =
                speakerMeta.speakerId !== undefined ||
                speakerMeta.speakerLabel !== undefined ||
                speakerMeta.speakerColorIndex !== undefined ||
                speakerMeta.speakerVoiceStatus !== undefined;
              const hasInputMeta =
                avgConfidence !== undefined ||
                uncertainSpans !== undefined ||
                speakingRateWpm !== undefined ||
                hasSpeakerMeta;
              const isProvisional = hasTextField && msg.provisional === true;
              if (
                transcriptText.length === 0 &&
                !isProvisional &&
                !hasInputMeta
              ) {
                return;
              }
              if (
                !isSonioxSession &&
                (transcriptText.length > 0 || isProvisional)
              ) {
                // Fresh user turn on un-keyed direct Gemini Live clears any stale Reply Now latch
                cancelledPlaybackTurnIdsRef.current.delete(0);
              }
              if (
                transcriptText.length > 0 &&
                shouldDropStrayAutoInputTranscript({
                  turnMode,
                  hasSentSpeechSinceTurnReset: hasSentSpeechForAutoTurn(),
                  activeLiveSourcesCount: activeLiveSourcesRef.current.size,
                  modelResponding: modelRespondingRef.current,
                })
              ) {
                // Drop phantom pre-speech fragment WITHOUT latching suppression onto the next real turn
                return;
              }
              const transcriptNow = Date.now();
              const inputMetaFields = {
                ...(avgConfidence !== undefined ? { avgConfidence } : {}),
                ...(uncertainSpans ? { uncertainSpans } : {}),
                ...(speakingRateWpm !== undefined ? { speakingRateWpm } : {}),
                ...speakerMeta,
              };

              if (transcriptText.length > 0) {
                autoLastConversationAtRef.current = transcriptNow;
                healthMonitorRef.current.onServerInputTranscript(
                  transcriptNow,
                  msgTurnId
                );
              }

              if (isProvisional) {
                turnBufferRef.current.setProvisionalInput(
                  msgTurnId,
                  transcriptText,
                  msgLangFields,
                  transcriptNow
                );
                if (hasInputMeta) {
                  turnBufferRef.current.setInputMetadata(
                    msgTurnId,
                    inputMetaFields,
                    transcriptNow
                  );
                }
                if (suppressedTurnIdsRef.current.has(msgTurnId)) return;
                if (finishingTurnRef.current && !finishTurnDoneRef.current) {
                  armFinishStallTimer(myGen);
                }
                onUpdateRef.current?.({
                  provisionalInput: transcriptText,
                  turnId: msgTurnId,
                  ...msgLangFields,
                  ...inputMetaFields,
                });
                return;
              }

              if (
                transcriptText.length > 0 &&
                turnMode === 'auto' &&
                !turnBufferRef.current.getTurn(msgTurnId)?.input
              ) {
                const elapsedMs =
                  activeLiveSourcesRef.current.size > 0
                    ? 0
                    : livePlaybackEndedAtRef.current > 0
                    ? Math.max(0, transcriptNow - livePlaybackEndedAtRef.current)
                    : 999999;
                turnInputElapsedByIdRef.current.set(msgTurnId, elapsedMs);
              }
              const turnEntry = turnBufferRef.current.appendInput(
                transcriptText,
                msgTurnId,
                transcriptNow,
                msgLangFields
              );
              if (transcriptText.length > 0) {
                turnInputLastAtByIdRef.current.set(msgTurnId, transcriptNow);
              }
              if (hasInputMeta) {
                turnBufferRef.current.setInputMetadata(
                  msgTurnId,
                  inputMetaFields,
                  transcriptNow
                );
              }
              if (
                speakingRateWpm !== undefined &&
                !recordedSpeakingRateTurnIdsRef.current.has(msgTurnId)
              ) {
                recordedSpeakingRateTurnIdsRef.current.add(msgTurnId);
                while (recordedSpeakingRateTurnIdsRef.current.size > 32) {
                  const oldest = recordedSpeakingRateTurnIdsRef.current
                    .values()
                    .next().value;
                  if (oldest === undefined) break;
                  recordedSpeakingRateTurnIdsRef.current.delete(oldest);
                }
                const triggerFastAdvisory =
                  healthMonitorRef.current.recordSpeakingRate({
                    wpm: speakingRateWpm,
                    avgConfidence,
                    nowMs: transcriptNow,
                  });
                if (triggerFastAdvisory) {
                  emitHealthEvent(
                    {
                      code: 'speaking_fast',
                      severity: 'info',
                      message:
                        'Speaking pace is fast; slowing slightly improves translation accuracy.',
                      detail: `${Math.round(speakingRateWpm)}wpm`,
                      atMs: transcriptNow,
                    },
                    transcriptNow
                  );
                } else {
                  syncDiagnosticsState(true, transcriptNow);
                }
              }

              // Confirmed-ASR-word barge-in (opt-in via bargeInEnabled): when enabled,
              // non-echo finalized speech during active full-duplex TTS playback cleanly
              // fades local TTS & sends cancelPlayback. When disabled (default), overlapping
              // speech stays queued behind the currently playing translation.
              if (
                isBargeInEnabled() &&
                msg.echoFiltered === true &&
                isEffectiveFullDuplex() &&
                activeLiveSourcesRef.current.size > 0 &&
                msgTurnId !== activePlaybackTurnIdRef.current &&
                isConfirmedBargeInText(
                  turnEntry.input,
                  serverDevOverridesRef.current.bargeInMinWords ??
                    params.devConfig?.bargeInMinWords ??
                    DEFAULT_SERVER_DEV_CONFIG.bargeInMinWords,
                  serverDevOverridesRef.current.bargeInMinChars ??
                    params.devConfig?.bargeInMinChars ??
                    DEFAULT_SERVER_DEV_CONFIG.bargeInMinChars
                )
              ) {
                performConfirmedBargeIn(msgTurnId);
              }

              if (suppressedTurnIdsRef.current.has(msgTurnId)) return;
              if (finishingTurnRef.current && !finishTurnDoneRef.current) {
                armFinishStallTimer(myGen);
              }
              onUpdateRef.current?.({
                ...(transcriptText.length > 0
                  ? { inputTranscript: transcriptText }
                  : {}),
                turnId: msgTurnId,
                ...msgLangFields,
                ...inputMetaFields,
                ...(typeof msg.echoFiltered === 'boolean'
                  ? { echoFiltered: msg.echoFiltered }
                  : {}),
              });
            } else if (
              msg.type === 'outputTranscript' &&
              (msg.text || (typeof msg.replaceText === 'string' && msg.replaceText))
            ) {
              if (shouldSuppressAutoTurnOutput(msgTurnId)) {
                return;
              }
              const replaceText =
                typeof msg.replaceText === 'string' && msg.replaceText
                  ? msg.replaceText
                  : undefined;
              const outputNow = Date.now();
              if (!turnFirstOutputRecordedRef.current.has(msgTurnId)) {
                turnFirstOutputRecordedRef.current.add(msgTurnId);
                const anchor =
                  turnMode === 'manual' && finishStartedAtRef.current > 0
                    ? finishStartedAtRef.current
                    : turnInputLastAtByIdRef.current.get(msgTurnId) ??
                      lastSpeechEndedAtRef.current;
                if (anchor > 0) {
                  clientTtftMsRef.current = Math.max(0, outputNow - anchor);
                }
              }
              if (queueBusyUntilRef.current > 0 || slowTranslationUntilRef.current > 0) {
                queueBusyUntilRef.current = 0;
                slowTranslationUntilRef.current = 0;
                syncDiagnosticsState(true, outputNow);
              }
              autoLastConversationAtRef.current = outputNow;
              healthMonitorRef.current.onServerOutputOrAudio(outputNow, msgTurnId);
              if (replaceText) {
                turnBufferRef.current.replaceOutput(
                  replaceText,
                  msgTurnId,
                  outputNow,
                  msgLangFields
                );
                lastSpokenOutputTextRef.current = replaceText.trim();
              } else {
                turnBufferRef.current.appendOutput(
                  msg.text,
                  msgTurnId,
                  outputNow,
                  msgLangFields
                );
              }
              if (
                !voiceOutputMutedRef.current &&
                !cancelledPlaybackTurnIdsRef.current.has(msgTurnId) &&
                (turnMode === 'auto' || finishingTurnRef.current)
              ) {
                respondingTurnIdsRef.current.add(msgTurnId);
                modelRespondingRef.current = true;
                modelRespondingAtRef.current = outputNow;
              }
              if (finishingTurnRef.current && !finishTurnDoneRef.current) {
                armFinishStallTimer(myGen, true);
              }
              onUpdateRef.current?.({
                outputTranscript: replaceText ?? msg.text,
                ...(replaceText ? { replaceOutputTranscript: true } : {}),
                turnId: msgTurnId,
                ...msgLangFields,
              });
            } else if (msg.type === 'audio' && msg.audio) {
              if (shouldSuppressAutoTurnOutput(msgTurnId)) {
                return;
              }
              const audioNow = Date.now();
              if (!turnFirstAudioRecordedRef.current.has(msgTurnId)) {
                turnFirstAudioRecordedRef.current.add(msgTurnId);
                const anchor =
                  turnMode === 'manual' && finishStartedAtRef.current > 0
                    ? finishStartedAtRef.current
                    : turnInputLastAtByIdRef.current.get(msgTurnId) ??
                      lastSpeechEndedAtRef.current;
                if (anchor > 0) {
                  clientTtfaMsRef.current = Math.max(0, audioNow - anchor);
                }
              }
              healthMonitorRef.current.onServerOutputOrAudio(audioNow, msgTurnId);
              if (queueBusyUntilRef.current > 0 || slowTranslationUntilRef.current > 0) {
                queueBusyUntilRef.current = 0;
                slowTranslationUntilRef.current = 0;
                syncDiagnosticsState(true, audioNow);
              }
              if (
                voiceOutputMutedRef.current ||
                cancelledPlaybackTurnIdsRef.current.has(msgTurnId)
              ) {
                if (finishingTurnRef.current && !finishTurnDoneRef.current) {
                  armFinishStallTimer(myGen, true);
                }
                return;
              }
              pushTurnAudioChunk(liveTurnAudioChunksRef.current, msgTurnId, msg.audio);
              if (turnMode === 'manual' && !finishingTurnRef.current) {
                if (deferredManualAudioRef.current.length < 3600) {
                  deferredManualAudioRef.current.push(msg.audio);
                }
                return;
              }
              const activePlayCtx = liveAudioCtxRef.current;
              if (activePlayCtx && activePlayCtx.state !== 'closed') {
                respondingTurnIdsRef.current.add(msgTurnId);
                audioProducedTurnIdsRef.current.add(msgTurnId);
                modelRespondingRef.current = true;
                modelRespondingAtRef.current = Date.now();
                turnProducedAudioRef.current = true;
                scheduleLivePcmChunk(msg.audio, msgTurnId);
              } else if (turnMode === 'auto' && !awaitingTapUnlockRef.current) {
                armNextTapAudioUnlock();
              }
              if (finishingTurnRef.current && !finishTurnDoneRef.current) {
                armFinishStallTimer(myGen, true);
              } else if (
                finishingTurnRef.current &&
                finishTurnDoneRef.current &&
                playbackWatchdogRef.current !== null
              ) {
                armPlaybackWatchdog(myGen);
              }
            } else if (msg.type === 'turnComplete') {
              if (
                turnMode === 'manual' &&
                (!finishingTurnRef.current || finishTurnDoneRef.current)
              ) {
                return;
              }
              turnCompleteReceivedTurnIdsRef.current.add(msgTurnId);
              const isEmptyTurn = Boolean(msg.empty);
              const parsedTurnTelemetry = parseLiveTurnTelemetry(msg.telemetry);
              if (parsedTurnTelemetry) {
                latestTurnTelemetryRef.current = parsedTurnTelemetry;
                syncDiagnosticsState(true, Date.now());
              }
              turnInputLastAtByIdRef.current.delete(msgTurnId);
              turnFirstOutputRecordedRef.current.delete(msgTurnId);
              turnFirstAudioRecordedRef.current.delete(msgTurnId);
              healthMonitorRef.current.onServerTurnEnded(Date.now(), msgTurnId);
              if (finishSafetyTimerRef.current !== null) {
                window.clearTimeout(finishSafetyTimerRef.current);
                finishSafetyTimerRef.current = null;
              }
              const wasSuppressed =
                !isEmptyTurn &&
                (suppressedTurnIdsRef.current.has(msgTurnId) ||
                  shouldSuppressAutoTurnOutput(msgTurnId));
              suppressedTurnIdsRef.current.delete(msgTurnId);
              cancelledPlaybackTurnIdsRef.current.delete(msgTurnId);
              turnInputElapsedByIdRef.current.delete(msgTurnId);
              const completedTurn = turnBufferRef.current.completeTurnOrDrain(
                rawTurnId,
                turnMode === 'manual'
              );

              if (!wasSuppressed && !isEmptyTurn && completedTurn.output.trim()) {
                lastSpokenOutputTextRef.current = completedTurn.output.trim();
                reconnectAttemptsRef.current = 0;
                autoLastConversationAtRef.current = Date.now();
              }
              if (!isEmptyTurn && !turnBufferRef.current.hasAnyContent()) {
                speechGateRef.current.onTurnCompleted();
              }

              respondingTurnIdsRef.current.delete(msgTurnId);
              modelRespondingRef.current = respondingTurnIdsRef.current.size > 0;
              const turnProducedAudio = audioProducedTurnIdsRef.current.delete(msgTurnId);
              let hadAudio =
                !wasSuppressed &&
                !isEmptyTurn &&
                (turnProducedAudio ||
                  (rawTurnId === undefined && turnProducedAudioRef.current));
              turnProducedAudioRef.current = audioProducedTurnIdsRef.current.size > 0;
              if (
                turnMode === 'manual' ||
                (!speechGateRef.current.isGateOpen() &&
                  !turnBufferRef.current.hasPendingInputOnly())
              ) {
                sentAudioFramesInTurnRef.current = 0;
              }
              lastSpeechEndedAtRef.current = 0;
              wasSpeakingInTurnRef.current = false;

              if (wasSuppressed) {
                liveTurnAudioChunksRef.current.delete(msgTurnId);
                deferredManualAudioRef.current = [];
                onUpdateRef.current?.({
                  turnComplete: true,
                  empty: true,
                  turnId: msgTurnId,
                });
                if (
                  pendingGoAwayReconnectRef.current &&
                  respondingTurnIdsRef.current.size === 0 &&
                  activeLiveSourcesRef.current.size === 0 &&
                  !turnBufferRef.current.hasAnyContent() &&
                  reconnectFnRef.current
                ) {
                  pendingGoAwayReconnectRef.current = false;
                  reconnectFnRef.current(liveSessionGenRef.current, 60);
                  return;
                }
                if (
                  liveReadyRef.current &&
                  !finishingTurnRef.current &&
                  respondingTurnIdsRef.current.size === 0 &&
                  activeLiveSourcesRef.current.size === 0
                ) {
                  setLiveState(
                    liveMutedRef.current || autoPausedForUnlockRef.current
                      ? 'muted'
                      : 'listening'
                  );
                }
                return;
              }

              if (isEmptyTurn && turnMode === 'auto' && !finishingTurnRef.current) {
                liveTurnAudioChunksRef.current.delete(msgTurnId);
                onUpdateRef.current?.({
                  turnComplete: true,
                  empty: true,
                  turnId: msgTurnId,
                });
                if (
                  pendingGoAwayReconnectRef.current &&
                  respondingTurnIdsRef.current.size === 0 &&
                  activeLiveSourcesRef.current.size === 0 &&
                  !turnBufferRef.current.hasAnyContent() &&
                  reconnectFnRef.current
                ) {
                  pendingGoAwayReconnectRef.current = false;
                  reconnectFnRef.current(liveSessionGenRef.current, 60);
                  return;
                }
                if (
                  liveReadyRef.current &&
                  respondingTurnIdsRef.current.size === 0 &&
                  activeLiveSourcesRef.current.size === 0
                ) {
                  setLiveState(
                    liveMutedRef.current || autoPausedForUnlockRef.current
                      ? 'muted'
                      : 'listening'
                  );
                }
                return;
              }

              if (
                deferredManualAudioRef.current.length > 0 &&
                !voiceOutputMutedRef.current
              ) {
                const remaining = deferredManualAudioRef.current;
                deferredManualAudioRef.current = [];
                hadAudio = true;
                for (const chunk of remaining) {
                  scheduleLivePcmChunk(chunk, msgTurnId);
                }
              }
              const thisTurnPlaybackFinished =
                !activeSourcesByTurnRef.current.has(msgTurnId);
              const alreadySentTerminalPlaybackEnded =
                playbackEndedSentTurnIdsRef.current.has(msgTurnId);
              if (
                hadAudio &&
                !voiceOutputMutedRef.current &&
                thisTurnPlaybackFinished &&
                !alreadySentTerminalPlaybackEnded
              ) {
                const ctx = liveAudioCtxRef.current;
                const hardwareTailMs = computePlaybackHardwareTailMs(
                  ctx?.baseLatency,
                  ctx?.outputLatency,
                  {
                    isBluetooth: Boolean(
                      trackDiagnosticsRef.current?.isBluetoothLabel
                    ),
                  }
                );
                if (activeLiveSourcesRef.current.size === 0) {
                  livePlaybackEndedAtRef.current = Math.max(
                    livePlaybackEndedAtRef.current,
                    Date.now() + hardwareTailMs
                  );
                }
                // Short clip whose Web Audio source ended BEFORE turnComplete arrived:
                // confirm playback end for this exact turnId right now.
                if (
                  isEffectiveFullDuplex() &&
                  ws.readyState === WebSocket.OPEN &&
                  liveReadyRef.current
                ) {
                  safeWsSend(
                    ws,
                    JSON.stringify({
                      type: 'playbackState',
                      state: 'ended',
                      ...(msgTurnId > 0 ? { turnId: msgTurnId } : {}),
                      hardwareTailMs,
                    })
                  );
                  playbackEndedSentTurnIdsRef.current.add(msgTurnId);
                }
              }
              const turnCompleteNow = Date.now();
              const turnAvgConfidence =
                parseOptionalFiniteNumber(msg.avgConfidence) ??
                completedTurn.avgConfidence;
              const turnUncertainSpans =
                parseUncertainSpans(msg.uncertainSpans) ??
                completedTurn.uncertainSpans;
              const turnSpeakingRateWpm =
                parseOptionalFiniteNumber(msg.speakingRateWpm) ??
                completedTurn.speakingRateWpm;
              const msgSpeakerMeta = parseGatheringTurnSpeakerMeta(msg);
              const turnSpeakerId =
                msgSpeakerMeta.speakerId ?? completedTurn.speakerId;
              const turnSpeakerLabel =
                msgSpeakerMeta.speakerLabel ?? completedTurn.speakerLabel;
              const turnSpeakerColorIndex =
                msgSpeakerMeta.speakerColorIndex ??
                completedTurn.speakerColorIndex;
              const turnSpeakerVoiceStatus =
                msgSpeakerMeta.speakerVoiceStatus ??
                completedTurn.speakerVoiceStatus;
              const alreadyRecordedSpeakingRate =
                recordedSpeakingRateTurnIdsRef.current.delete(msgTurnId);
              if (
                !alreadyRecordedSpeakingRate &&
                !isEmptyTurn &&
                turnSpeakingRateWpm !== undefined
              ) {
                const triggerFastAdvisory =
                  healthMonitorRef.current.recordSpeakingRate({
                    wpm: turnSpeakingRateWpm,
                    avgConfidence: turnAvgConfidence,
                    nowMs: turnCompleteNow,
                  });
                if (triggerFastAdvisory) {
                  emitHealthEvent(
                    {
                      code: 'speaking_fast',
                      severity: 'info',
                      message:
                        'Speaking pace is fast; slowing slightly improves translation accuracy.',
                      detail: `${Math.round(turnSpeakingRateWpm)}wpm`,
                      atMs: turnCompleteNow,
                    },
                    turnCompleteNow
                  );
                } else {
                  syncDiagnosticsState(true, turnCompleteNow);
                }
              }
              if (queueBusyUntilRef.current > 0 || slowTranslationUntilRef.current > 0) {
                queueBusyUntilRef.current = 0;
                slowTranslationUntilRef.current = 0;
              }
              syncDiagnosticsState(true, turnCompleteNow);

              // Server sequences spoken audio per turn, so take exactly this turn's chunks
              // (auto) and never wipe another overlapping turn's replay audio.
              const capturedChunks = takeTurnAudioChunks(
                liveTurnAudioChunksRef.current,
                turnMode === 'auto' ? msgTurnId : undefined
              );
              const turnAudioDataUrl = pcm24kChunksToWavDataUrl(
                capturedChunks,
                24000
              );
              const inputAudioBase64 =
                turnMode === 'manual'
                  ? getCapturedManualInputWavBase64()
                  : undefined;
              onUpdateRef.current?.({
                turnComplete: true,
                empty: isEmptyTurn || undefined,
                turnId: msgTurnId,
                ...msgLangFields,
                ...(turnAvgConfidence !== undefined
                  ? { avgConfidence: turnAvgConfidence }
                  : {}),
                ...(turnUncertainSpans ? { uncertainSpans: turnUncertainSpans } : {}),
                ...(turnSpeakingRateWpm !== undefined
                  ? { speakingRateWpm: turnSpeakingRateWpm }
                  : {}),
                ...(turnSpeakerId !== undefined
                  ? { speakerId: turnSpeakerId }
                  : {}),
                ...(turnSpeakerLabel !== undefined
                  ? { speakerLabel: turnSpeakerLabel }
                  : {}),
                ...(turnSpeakerColorIndex !== undefined
                  ? { speakerColorIndex: turnSpeakerColorIndex }
                  : {}),
                ...(turnSpeakerVoiceStatus !== undefined
                  ? { speakerVoiceStatus: turnSpeakerVoiceStatus }
                  : {}),
                turnAudioDataUrl,
                inputAudioBase64,
                inputAudioMimeType: inputAudioBase64 ? 'audio/wav' : undefined,
                echoFiltered:
                  typeof msg.echoFiltered === 'boolean'
                    ? msg.echoFiltered
                    : isEffectiveFullDuplex() || undefined,
              });
              if (finishingTurnRef.current) {
                finishTurnDoneRef.current = true;
                if (activeLiveSourcesRef.current.size === 0) {
                  const remainingTailMs =
                    hadAudio && !voiceOutputMutedRef.current
                      ? Math.max(0, livePlaybackEndedAtRef.current - Date.now())
                      : 0;
                  if (remainingTailMs > 20) {
                    if (tailDrainTimerRef.current !== null) {
                      window.clearTimeout(tailDrainTimerRef.current);
                    }
                    tailDrainTimerRef.current = window.setTimeout(() => {
                      tailDrainTimerRef.current = null;
                      if (
                        liveSessionGenRef.current === myGen &&
                        activeLiveSourcesRef.current.size === 0 &&
                        finishingTurnRef.current &&
                        finishTurnDoneRef.current
                      ) {
                        stopLiveStream();
                      }
                    }, computePlaybackDrainTailMs(remainingTailMs));
                  } else {
                    stopLiveStream();
                  }
                } else {
                  // Guard against iOS/iPadOS suspended AudioContext where src.onended never fires
                  // while allowing long translations (>20s) to play completely without cutoff.
                  armPlaybackWatchdog(myGen);
                }
              } else if (activeLiveSourcesRef.current.size === 0) {
                if (
                  pendingGoAwayReconnectRef.current &&
                  respondingTurnIdsRef.current.size === 0 &&
                  !turnBufferRef.current.hasAnyContent() &&
                  !speechGateRef.current.isGateOpen() &&
                  reconnectFnRef.current
                ) {
                  pendingGoAwayReconnectRef.current = false;
                  reconnectFnRef.current(liveSessionGenRef.current, 60);
                } else if (
                  liveReadyRef.current &&
                  respondingTurnIdsRef.current.size === 0 &&
                  (!hadAudio ||
                    voiceOutputMutedRef.current ||
                    liveMutedRef.current ||
                    autoPausedForUnlockRef.current ||
                    isEffectiveFullDuplex())
                ) {
                  setLiveState(
                    liveMutedRef.current || autoPausedForUnlockRef.current
                      ? 'muted'
                      : 'listening'
                  );
                }
              }
            } else if (msg.type === 'interrupted') {
              const keepBufferedAudioPlaying =
                shouldIgnoreUpstreamLiveInterruption({
                  turnMode,
                  activeSourcesCount: activeLiveSourcesRef.current.size,
                  voiceOutputMuted: voiceOutputMutedRef.current,
                  finishingTurn: finishingTurnRef.current,
                });
              const completedInterruptedTurn = keepBufferedAudioPlaying
                ? turnBufferRef.current.completeTurnOrDrain(rawTurnId, false)
                : null;
              const capturedInterruptedChunks = keepBufferedAudioPlaying
                ? takeTurnAudioChunks(
                    liveTurnAudioChunksRef.current,
                    turnMode === 'auto' ? msgTurnId : undefined
                  )
                : [];
              // Always clear server turn state even when keeping buffered Web Audio playing,
              // because Gemini Live sends `interrupted` INSTEAD of `turnComplete`.
              healthMonitorRef.current.onServerTurnEnded(Date.now(), msgTurnId);
              recordedSpeakingRateTurnIdsRef.current.delete(msgTurnId);
              turnInputElapsedByIdRef.current.delete(msgTurnId);
              turnInputLastAtByIdRef.current.delete(msgTurnId);
              turnFirstOutputRecordedRef.current.delete(msgTurnId);
              turnFirstAudioRecordedRef.current.delete(msgTurnId);
              suppressedTurnIdsRef.current.delete(msgTurnId);
              cancelledPlaybackTurnIdsRef.current.delete(msgTurnId);
              respondingTurnIdsRef.current.delete(msgTurnId);
              audioProducedTurnIdsRef.current.delete(msgTurnId);
              modelRespondingRef.current = respondingTurnIdsRef.current.size > 0;
              turnProducedAudioRef.current = audioProducedTurnIdsRef.current.size > 0;
              sentAudioFramesInTurnRef.current = 0;
              deferredManualAudioRef.current = [];
              if (keepBufferedAudioPlaying) {
                if (completedInterruptedTurn && completedInterruptedTurn.output.trim()) {
                  lastSpokenOutputTextRef.current =
                    completedInterruptedTurn.output.trim();
                  reconnectAttemptsRef.current = 0;
                  autoLastConversationAtRef.current = Date.now();
                  onUpdateRef.current?.({
                    turnComplete: true,
                    turnId: msgTurnId,
                    ...msgLangFields,
                    ...(completedInterruptedTurn.speakerId !== undefined
                      ? { speakerId: completedInterruptedTurn.speakerId }
                      : {}),
                    ...(completedInterruptedTurn.speakerLabel !== undefined
                      ? { speakerLabel: completedInterruptedTurn.speakerLabel }
                      : {}),
                    ...(completedInterruptedTurn.speakerColorIndex !== undefined
                      ? {
                          speakerColorIndex:
                            completedInterruptedTurn.speakerColorIndex,
                        }
                      : {}),
                    ...(completedInterruptedTurn.speakerVoiceStatus !== undefined
                      ? {
                          speakerVoiceStatus:
                            completedInterruptedTurn.speakerVoiceStatus,
                        }
                      : {}),
                    turnAudioDataUrl: pcm24kChunksToWavDataUrl(
                      capturedInterruptedChunks,
                      24000
                    ),
                    echoFiltered: isEffectiveFullDuplex() || undefined,
                  });
                } else {
                  onUpdateRef.current?.({ interrupted: true, turnId: msgTurnId });
                }
                return;
              }
              turnBufferRef.current.interruptTurn(msgTurnId, true);
              liveTurnAudioChunksRef.current.delete(msgTurnId);
              stopAllLiveOutputAudio(220);
              const cb = onUpdateRef.current;
              const wasFinishing = finishingTurnRef.current;
              if (wasFinishing) {
                stopLiveStream();
              } else if (
                pendingGoAwayReconnectRef.current &&
                respondingTurnIdsRef.current.size === 0 &&
                activeLiveSourcesRef.current.size === 0 &&
                !turnBufferRef.current.hasAnyContent() &&
                reconnectFnRef.current
              ) {
                pendingGoAwayReconnectRef.current = false;
                reconnectFnRef.current(liveSessionGenRef.current, 60);
              } else if (liveReadyRef.current) {
                setLiveState(
                  liveMutedRef.current || autoPausedForUnlockRef.current
                    ? 'muted'
                    : 'listening'
                );
              }
              cb?.({
                interrupted: true,
                turnId: msgTurnId,
                ...(wasFinishing ? { streamStopped: true } : {}),
              });
            } else if (msg.type === 'goAway') {
              if (turnMode === 'auto') {
                if (
                  activeLiveSourcesRef.current.size === 0 &&
                  !modelRespondingRef.current &&
                  !turnBufferRef.current.hasAnyContent() &&
                  !speechGateRef.current.isGateOpen()
                ) {
                  scheduleAutoReconnect(80, false);
                } else {
                  pendingGoAwayReconnectRef.current = true;
                }
              }
            } else if (msg.type === 'error') {
              if (
                !msg.fatal &&
                turnMode === 'auto' &&
                !manualStopRef.current &&
                reconnectAttemptsRef.current < AUTO_RECONNECT_MAX_ATTEMPTS
              ) {
                sessionHandleRef.current = null;
                const backoff = computeAutoReconnectBackoffMs(
                  reconnectAttemptsRef.current
                );
                if (scheduleAutoReconnect(backoff, true)) {
                  return;
                }
              }
              if (
                shouldSwitchManualTurnToLocalCapture({
                  turnMode,
                  manualStop: manualStopRef.current,
                  finishingTurn: finishingTurnRef.current,
                  micPipelineActive:
                    micPipelineActiveRef.current || isStartingMicRef.current,
                })
              ) {
                detachFailedWsForLocalManualCapture();
                return;
              }
              const cb = onUpdateRef.current;
              const inputAudioBase64 =
                turnMode === 'manual' ? getCapturedManualInputWavBase64() : undefined;
              stopLiveStream();
              cb?.({
                error: msg.error || 'Live interpreter connection error.',
                inputAudioBase64,
                inputAudioMimeType: inputAudioBase64 ? 'audio/wav' : undefined,
              });
            }
          } catch {
            // Ignore malformed message
          }
        };

        ws.onerror = () => {
          if (liveSessionGenRef.current !== myGen || wsRef.current !== ws) return;
          if (turnMode === 'auto' && !manualStopRef.current) {
            const backoff = computeAutoReconnectBackoffMs(
              reconnectAttemptsRef.current
            );
            if (scheduleAutoReconnect(backoff, true)) {
              return;
            }
          }
          if (
            shouldSwitchManualTurnToLocalCapture({
              turnMode,
              manualStop: manualStopRef.current,
              finishingTurn: finishingTurnRef.current,
              micPipelineActive:
                micPipelineActiveRef.current || isStartingMicRef.current,
            })
          ) {
            detachFailedWsForLocalManualCapture();
            return;
          }
          const cb = onUpdateRef.current;
          const inputAudioBase64 =
            turnMode === 'manual' ? getCapturedManualInputWavBase64() : undefined;
          stopLiveStream();
          cb?.({
            error: 'Could not connect to live voice interpreter.',
            inputAudioBase64,
            inputAudioMimeType: inputAudioBase64 ? 'audio/wav' : undefined,
          });
        };

        ws.onclose = () => {
          if (liveSessionGenRef.current !== myGen || wsRef.current !== ws) return;
          if (socketReconnectScheduled) return;
          if (turnMode === 'auto' && !manualStopRef.current) {
            const backoff = computeAutoReconnectBackoffMs(
              reconnectAttemptsRef.current
            );
            if (scheduleAutoReconnect(backoff, true)) {
              return;
            }
          }
          if (
            shouldSwitchManualTurnToLocalCapture({
              turnMode,
              manualStop: manualStopRef.current,
              finishingTurn: finishingTurnRef.current,
              micPipelineActive:
                micPipelineActiveRef.current || isStartingMicRef.current,
            })
          ) {
            detachFailedWsForLocalManualCapture();
            return;
          }
          const cb = onUpdateRef.current;
          const wasFinishing = finishingTurnRef.current;
          const wasManualStop = manualStopRef.current;
          const capturedChunks = takeTurnAudioChunks(liveTurnAudioChunksRef.current);
          const turnAudioDataUrl = pcm24kChunksToWavDataUrl(capturedChunks, 24000);
          const inputAudioBase64 =
            turnMode === 'manual' ? getCapturedManualInputWavBase64() : undefined;

          // If the socket closed while spoken translation audio is still playing in Web Audio,
          // let all queued buffers finish speaking cleanly before tearing down the AudioContext.
          if (
            wasFinishing &&
            activeLiveSourcesRef.current.size > 0 &&
            !voiceOutputMutedRef.current
          ) {
            wsRef.current = null;
            liveReadyRef.current = false;
            if (heartbeatRef.current !== null) {
              window.clearInterval(heartbeatRef.current);
              heartbeatRef.current = null;
            }
            if (finishSafetyTimerRef.current !== null) {
              window.clearTimeout(finishSafetyTimerRef.current);
              finishSafetyTimerRef.current = null;
            }
            if (!finishTurnDoneRef.current) {
              finishTurnDoneRef.current = true;
              cb?.({
                turnComplete: true,
                turnAudioDataUrl,
                inputAudioBase64,
                inputAudioMimeType: inputAudioBase64 ? 'audio/wav' : undefined,
              });
            }
            armPlaybackWatchdog(myGen);
            return;
          }

          stopLiveStream();
          if (wasFinishing) {
            cb?.({
              turnComplete: true,
              turnAudioDataUrl,
              inputAudioBase64,
              inputAudioMimeType: inputAudioBase64 ? 'audio/wav' : undefined,
            });
          } else if (turnMode === 'auto' && !wasManualStop) {
            // Reconnect attempts exhausted on an unexpected WS close -> surface a clear error
            cb?.({
              error: 'Live voice connection lost. Tap Live to reconnect.',
            });
          } else {
            cb?.({
              closed: true,
              inputAudioBase64,
              inputAudioMimeType: inputAudioBase64 ? 'audio/wav' : undefined,
            });
          }
        };
      };

      // Open WebSocket in parallel with microphone acquisition so handshake overlaps getUserMedia.
      openLiveWebSocket(false);

      let stream: MediaStream;
      try {
        stream = await micPromise;
      } catch (err) {
        if (liveSessionGenRef.current !== myGen) {
          // Superseded or manually stopped while getUserMedia was pending — swallow stale error
          return;
        }
        isStartingMicRef.current = false;
        stopLiveStream();
        throw err;
      }

      if (liveSessionGenRef.current !== myGen) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      streamRef.current = stream;
      // On iOS Safari / Bluetooth headsets, acquiring getUserMedia can briefly suspend/interrupt
      // the gesture-unlocked AudioContext. Retry bounded resume() on the SAME context instead of
      // hanging indefinitely or creating a new AudioContext unnecessarily.
      const currentCtx = liveAudioCtxRef.current;
      if (currentCtx && currentCtx.state !== 'running') {
        await resumeAudioContextBounded(currentCtx, 700);
        const stateAfterFirstResume =
          currentCtx.state as AudioContextState | 'interrupted';
        if (
          liveSessionGenRef.current === myGen &&
          stateAfterFirstResume !== 'running' &&
          stateAfterFirstResume !== 'closed'
        ) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 60));
          const stateAfterWait =
            currentCtx.state as AudioContextState | 'interrupted';
          if (liveSessionGenRef.current === myGen && stateAfterWait !== 'closed') {
            await resumeAudioContextBounded(currentCtx, 700);
          }
        }
      }
      if (liveSessionGenRef.current !== myGen || manualStopRef.current) {
        if (liveSessionGenRef.current === myGen) {
          isStartingMicRef.current = false;
        }
        return;
      }
      const postMicCtx = liveAudioCtxRef.current;
      const postMicState = postMicCtx ? postMicCtx.state : null;
      if (
        liveSessionGenRef.current === myGen &&
        shouldRecreateAudioContextPostMic(postMicState)
      ) {
        liveOutputBusRef.current?.disconnect();
        liveOutputBusRef.current = null;
        if (postMicCtx) {
          postMicCtx.onstatechange = null;
        }
        const freshCtx = new AudioCtx();
        liveAudioCtxRef.current = freshCtx;
        preferScriptProcessorRef.current = false;
        liveOutputBusRef.current = createConfiguredOutputBus(freshCtx);
        attachAudioContextStateListener(freshCtx);
        await resumeAudioContextBounded(freshCtx, 700);
        nextStartTimeRef.current = freshCtx.currentTime;
      }
      if (liveSessionGenRef.current !== myGen || manualStopRef.current) {
        if (liveSessionGenRef.current === myGen) {
          isStartingMicRef.current = false;
        }
        return;
      }
      acquireWakeLock().catch(() => {});

      attachTrackRecoveryListeners(stream);
      refreshTrackDiagnostics(stream, liveAudioCtxRef.current, false);

      if (
        typeof navigator !== 'undefined' &&
        navigator.mediaDevices &&
        typeof navigator.mediaDevices.addEventListener === 'function'
      ) {
        const handleDeviceChange = () => {
          if (liveSessionGenRef.current !== myGen || manualStopRef.current) {
            return;
          }
          refreshTrackDiagnostics(
            streamRef.current,
            liveAudioCtxRef.current,
            true
          );
        };
        navigator.mediaDevices.addEventListener(
          'devicechange',
          handleDeviceChange
        );
        deviceChangeCleanupRef.current = () => {
          navigator.mediaDevices.removeEventListener(
            'devicechange',
            handleDeviceChange
          );
        };
      }

      // Begin mic buffering right away once AudioContext is running so opening words are never lost.
      // In Auto mode, if AudioContext remained suspended/interrupted after bounded retries, arm
      // tap-unlock instead of poisoning micPipelineActiveRef on a dead context.
      if (
        turnMode === 'auto' &&
        liveAudioCtxRef.current?.state !== 'running'
      ) {
        isStartingMicRef.current = false;
        armNextTapAudioUnlock();
      } else {
        clearNextTapAudioUnlock();
        startMicPipeline();
      }

      // Continuous self-healing watchdog + foreground/network recovery for hands-free Auto Live
      if (turnMode === 'auto') {
        if (
          typeof document === 'undefined' ||
          document.visibilityState === 'visible'
        ) {
          wasBackgroundedDuringAutoRef.current = false;
          hiddenAtRef.current = 0;
        }

        const performAutoForegroundResume = (force = false) => {
          if (liveSessionGenRef.current !== myGen || manualStopRef.current) return;
          if (
            typeof document !== 'undefined' &&
            document.visibilityState === 'hidden'
          ) {
            return;
          }

          const now = Date.now();
          const returnedFromBackground = wasBackgroundedDuringAutoRef.current;
          const activeWs = wsRef.current;
          const deadlockedReconnect = isAutoReconnectDeadlocked({
            isDocumentVisible: true,
            isReconnecting: reconnectingFlagRef.current,
            hasSocket: Boolean(activeWs),
            hasReconnectTimer: reconnectTimerRef.current !== null,
          });
          if (
            !force &&
            !deadlockedReconnect &&
            !shouldTriggerForegroundRecovery({
              wasHidden: returnedFromBackground,
              lastRecoveryAtMs: lastAutoResumeAtRef.current,
              nowMs: now,
              minIntervalMs: 1_200,
            })
          ) {
            return;
          }
          const hiddenDurationMs =
            hiddenAtRef.current > 0
              ? Math.max(0, now - hiddenAtRef.current)
              : 999_999;
          wasBackgroundedDuringAutoRef.current = false;
          hiddenAtRef.current = 0;
          lastAutoResumeAtRef.current = now;

          // Give resumed AudioContext a clean grace window before audio-stall recovery can fire
          healthMonitorRef.current.markAudioRecoveryAttempted(now);
          if (
            liveAudioCtxRef.current &&
            shouldResumeAudioContextState(liveAudioCtxRef.current.state)
          ) {
            liveAudioCtxRef.current.resume().catch(() => {});
          }
          const tracks = streamRef.current?.getAudioTracks() ?? [];
          const forceMicReacquire = shouldForceReacquireMicOnWake(tracks);
          if (
            returnedFromBackground ||
            force ||
            forceMicReacquire ||
            !micPipelineActiveRef.current ||
            (liveAudioCtxRef.current && liveAudioCtxRef.current.state !== 'running')
          ) {
            recoverAudioPipeline(forceMicReacquire, true).catch(() => {});
          }
          const wsOpen = Boolean(
            activeWs && activeWs.readyState === WebSocket.OPEN
          );
          if (
            shouldProbeSocketInsteadOfReconnectOnWake({
              hiddenDurationMs,
              wsOpen,
              liveReady: liveReadyRef.current,
              force,
            })
          ) {
            if (safeWsSend(activeWs, JSON.stringify({ type: 'ping' }))) {
              lastPingSentAtRef.current = now;
              healthMonitorRef.current.onPingSent(now);
            }
          } else if (
            returnedFromBackground ||
            force ||
            deadlockedReconnect ||
            !activeWs ||
            activeWs.readyState === WebSocket.CLOSING ||
            activeWs.readyState === WebSocket.CLOSED
          ) {
            reconnectAttemptsRef.current = 0;
            sessionHandleRef.current = null;
            reconnectFnRef.current?.(myGen, 100, true, false);
          }
        };

        const handleVisibilityChange = () => {
          if (liveSessionGenRef.current !== myGen || manualStopRef.current) return;
          if (document.visibilityState === 'hidden') {
            wasBackgroundedDuringAutoRef.current = true;
            if (hiddenAtRef.current === 0) {
              hiddenAtRef.current = Date.now();
            }
            return;
          }
          if (document.visibilityState !== 'visible') return;
          performAutoForegroundResume(false);
        };

        const handleOnline = () => {
          if (liveSessionGenRef.current !== myGen || manualStopRef.current) return;
          reconnectAttemptsRef.current = 0;
          const activeWs = wsRef.current;
          if (
            reconnectingFlagRef.current ||
            !activeWs ||
            activeWs.readyState !== WebSocket.OPEN
          ) {
            sessionHandleRef.current = null;
            reconnectFnRef.current?.(myGen, 120, true, false);
          }
        };

        const handleAutoPageShow = (ev: PageTransitionEvent) => {
          if (liveSessionGenRef.current !== myGen || manualStopRef.current) {
            return;
          }
          if (
            shouldRecoverOnPageShow(
              ev.persisted,
              wasBackgroundedDuringAutoRef.current
            )
          ) {
            wasBackgroundedDuringAutoRef.current = true;
            performAutoForegroundResume(ev.persisted);
          }
        };

        const handleAutoResume = () => {
          if (liveSessionGenRef.current !== myGen || manualStopRef.current) {
            return;
          }
          wasBackgroundedDuringAutoRef.current = true;
          performAutoForegroundResume(false);
        };

        const handleAutoFocus = () => {
          if (
            liveSessionGenRef.current !== myGen ||
            manualStopRef.current ||
            !wasBackgroundedDuringAutoRef.current
          ) {
            return;
          }
          performAutoForegroundResume(false);
        };

        document.addEventListener('visibilitychange', handleVisibilityChange);
        document.addEventListener('resume', handleAutoResume);
        window.addEventListener('online', handleOnline);
        window.addEventListener('pageshow', handleAutoPageShow);
        window.addEventListener('focus', handleAutoFocus);
        visibilityCleanupRef.current = () => {
          document.removeEventListener('visibilitychange', handleVisibilityChange);
          document.removeEventListener('resume', handleAutoResume);
          window.removeEventListener('online', handleOnline);
          window.removeEventListener('pageshow', handleAutoPageShow);
          window.removeEventListener('focus', handleAutoFocus);
        };

        healthTickTimerRef.current = window.setInterval(() => {
          if (liveSessionGenRef.current !== myGen || manualStopRef.current) {
            return;
          }
          const now = Date.now();
          const isVisible =
            typeof document === 'undefined' ||
            document.visibilityState === 'visible';

          if (
            isVisible &&
            liveAudioCtxRef.current &&
            shouldResumeAudioContextState(liveAudioCtxRef.current.state)
          ) {
            liveAudioCtxRef.current.resume().catch(() => {});
          }

          // Self-heal rapid double-background deadlock where ws was detached while hidden
          // and a debounced wake left reconnectingFlagRef=true with no pending reconnect timer.
          if (
            isAutoReconnectDeadlocked({
              isDocumentVisible: isVisible,
              isReconnecting: reconnectingFlagRef.current,
              hasSocket: Boolean(wsRef.current),
              hasReconnectTimer: reconnectTimerRef.current !== null,
            })
          ) {
            reconnectAttemptsRef.current = 0;
            sessionHandleRef.current = null;
            reconnectFnRef.current?.(myGen, 100, true, false);
            return;
          }

          if (
            pendingGoAwayReconnectRef.current &&
            !reconnectingFlagRef.current &&
            respondingTurnIdsRef.current.size === 0 &&
            activeLiveSourcesRef.current.size === 0 &&
            !turnBufferRef.current.hasAnyContent() &&
            !speechGateRef.current.isGateOpen() &&
            reconnectFnRef.current
          ) {
            pendingGoAwayReconnectRef.current = false;
            reconnectFnRef.current(myGen, 60);
            return;
          }

          const prunedTurnIds = turnBufferRef.current.pruneStaleTurnIds(now, 25_000);
          for (const prunedId of prunedTurnIds) {
            turnInputElapsedByIdRef.current.delete(prunedId);
            turnInputLastAtByIdRef.current.delete(prunedId);
            turnFirstOutputRecordedRef.current.delete(prunedId);
            turnFirstAudioRecordedRef.current.delete(prunedId);
            liveTurnAudioChunksRef.current.delete(prunedId);
            recordedSpeakingRateTurnIdsRef.current.delete(prunedId);
            suppressedTurnIdsRef.current.delete(prunedId);
            cancelledPlaybackTurnIdsRef.current.delete(prunedId);
            turnCompleteReceivedTurnIdsRef.current.delete(prunedId);
            playbackEndedSentTurnIdsRef.current.delete(prunedId);
            respondingTurnIdsRef.current.delete(prunedId);
            audioProducedTurnIdsRef.current.delete(prunedId);
          }
          syncDiagnosticsState(false, now);

          // Enforce cumulative Auto Live idle (15 min) and max-age (90 min) caps across
          // proactive 8-minute Gemini rotations so forgotten sessions never bill indefinitely.
          if (
            !speechGateRef.current.isGateOpen() &&
            !modelRespondingRef.current &&
            activeLiveSourcesRef.current.size === 0 &&
            !turnBufferRef.current.hasAnyContent()
          ) {
            if (
              autoLastConversationAtRef.current > 0 &&
              now - autoLastConversationAtRef.current >= AUTO_LIVE_CLIENT_IDLE_TIMEOUT_MS
            ) {
              const cb = onUpdateRef.current;
              stopLiveStream();
              cb?.({
                error:
                  'Auto Live paused after 15 minutes of silence. Tap Live to resume.',
              });
              return;
            }
            if (
              autoSessionStartedAtRef.current > 0 &&
              now - autoSessionStartedAtRef.current >= AUTO_LIVE_CLIENT_MAX_AGE_MS
            ) {
              const cb = onUpdateRef.current;
              stopLiveStream();
              cb?.({
                error:
                  'Auto Live session reached the 90-minute limit. Tap Live to start a fresh session.',
              });
              return;
            }
          }

          const action = healthMonitorRef.current.evaluateTick({
            now,
            turnMode,
            liveReady: liveReadyRef.current,
            isMuted: liveMutedRef.current,
            isReconnecting: reconnectingFlagRef.current,
            isDocumentVisible: isVisible,
            isSpeechGateOpen: speechGateRef.current.isGateOpen(),
            needsProactiveClientRotation:
              Boolean(sessionModelRef.current) &&
              !sessionModelRef.current.startsWith('soniox-'),
            activeLiveSourcesCount: activeLiveSourcesRef.current.size,
            modelResponding: modelRespondingRef.current,
            hasPendingInputTranscript: turnBufferRef.current.hasPendingInputOnly(),
            hasPendingOutputTranscript: turnBufferRef.current.hasAnyOutput(),
          });

          if (action.kind === 'clear-orphaned-playback') {
            const activeCtx = liveAudioCtxRef.current;
            if (
              activeCtx &&
              activeCtx.state === 'running' &&
              nextStartTimeRef.current > activeCtx.currentTime + 0.15
            ) {
              // Web Audio clock confirms speech is still playing; extend expected end instead of cutting off
              healthMonitorRef.current.onPlaybackScheduled(
                now,
                (nextStartTimeRef.current - activeCtx.currentTime) * 1000
              );
            } else {
              stopAllLiveOutputAudio(0);
              echoShieldRef.current.reset();
              livePlaybackEndedAtRef.current = 0;
              forcedHoldUntilRef.current = 0;
              if (liveReadyRef.current && !finishingTurnRef.current) {
                setLiveState(
                  liveMutedRef.current || autoPausedForUnlockRef.current
                    ? 'muted'
                    : 'listening'
                );
              }
            }
          } else if (action.kind === 'recover-audio-pipeline') {
            recoverAudioPipeline(false, true).catch(() => {});
          } else if (
            action.kind === 'reconnect-heartbeat-timeout' ||
            action.kind === 'reconnect-upstream-stall' ||
            action.kind === 'proactive-rotate'
          ) {
            const isFailureReconnect = action.kind !== 'proactive-rotate';
            const reconnectDelay = isFailureReconnect
              ? reconnectAttemptsRef.current > 0
                ? computeAutoReconnectBackoffMs(reconnectAttemptsRef.current)
                : 120
              : 80;
            sessionHandleRef.current = null;
            turnBufferRef.current.clear();
            turnInputElapsedByIdRef.current.clear();
            suppressedTurnIdsRef.current.clear();
            const scheduled = reconnectFnRef.current?.(
              myGen,
              reconnectDelay,
              true,
              isFailureReconnect
            );
            if (scheduled === false) {
              // Reconnect budget exhausted on a dead/stalled socket -> stop cleanly & notify user
              const cb = onUpdateRef.current;
              stopLiveStream();
              cb?.({
                error: 'Live voice connection lost. Tap Live to reconnect.',
              });
            }
          }
        }, 2000);
      }
    },
    [
      acquireWakeLock,
      armFinishStallTimer,
      armPlaybackWatchdog,
      closeLiveAudioContextNow,
      createConfiguredOutputBus,
      disconnectMicCaptureNodesOnly,
      emitHealthEvent,
      externalPlaybackEndedAtRef,
      flushPendingResamplerSamples,
      getCapturedManualInputWavBase64,
      isEffectiveFullDuplex,
      isExternalPlaybackActiveRef,
      isRuntimeEchoLeakActive,
      isSimultaneousActive,
      lastNoiseFloorRef,
      maybeSendAmbientUpdate,
      resetLiveOutputDuck,
      scheduleLiveOutputDuck,
      scheduleLivePcmChunk,
      stopAllLiveOutputAudio,
      stopAudioPlayback,
      stopLiveMicCaptureOnly,
      stopLiveStream,
      syncDiagnosticsState,
      syncLiveOutputBusConfig,
      updateVoiceDetectedState,
    ]
  );

  // CRITICAL for iOS Safari / Android PWA lock-screen & app-switch recovery:
  // Closing idle AudioContexts when the app backgrounds releases the OS AVAudioSession cleanly
  // before sleep, and flagging `wasBackgroundedSinceCreateRef` guarantees the very next tap
  // synchronously creates a brand-new gesture-unlocked AudioContext instead of reusing a zombie one.
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;

    const handleBackground = () => {
      wasBackgroundedSinceCreateRef.current = true;
      audioCtxSuspectRef.current = true;

      const bgAction = resolveVoiceBackgroundAction({
        isStreamingLive: isStreamingLiveRef.current,
        turnMode: liveTurnModeRef.current,
        finishingTurn: finishingTurnRef.current,
        isStartingMic: isStartingMicRef.current,
      });

      if (bgAction === 'close-idle-audio') {
        closeLiveAudioContextNow();
        return;
      }

      if (bgAction === 'abort-manual-turn') {
        // Abort ANY in-flight manual turn (recording, starting mic, translating, or speaking)
        // when the OS backgrounds/locks/freezes the app so returning never gets stuck at 'translating'.
        const cb = onUpdateRef.current;
        stopLiveStream();
        closeLiveAudioContextNow();
        cb?.({ closed: true, discarded: true });
        return;
      }

      // Auto Live background suspend: cancel background reconnect timers so we do not burn
      // retry attempts while the OS has suspended the network stack, and stop stale playback.
      wasBackgroundedDuringAutoRef.current = true;
      if (hiddenAtRef.current === 0) {
        hiddenAtRef.current = Date.now();
      }
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (activeLiveSourcesRef.current.size > 0) {
        const activeWs = wsRef.current;
        if (
          activeWs &&
          activeWs.readyState === WebSocket.OPEN &&
          liveReadyRef.current
        ) {
          safeWsSend(activeWs, JSON.stringify({ type: 'cancelPlayback' }));
        }
      }
      stopAllLiveOutputAudio(0);
      if (
        liveReadyRef.current &&
        !finishingTurnRef.current &&
        !reconnectingFlagRef.current
      ) {
        setLiveState(
          liveMutedRef.current || autoPausedForUnlockRef.current
            ? 'muted'
            : 'listening'
        );
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        handleBackground();
      }
    };

    const handlePageShow = (ev: PageTransitionEvent) => {
      if (
        shouldRecoverOnPageShow(
          ev.persisted,
          wasBackgroundedSinceCreateRef.current
        )
      ) {
        wasBackgroundedSinceCreateRef.current = true;
        audioCtxSuspectRef.current = true;
        if (!isStreamingLiveRef.current) {
          closeLiveAudioContextNow();
        }
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    document.addEventListener('freeze', handleBackground);
    window.addEventListener('pagehide', handleBackground);
    window.addEventListener('pageshow', handlePageShow);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      document.removeEventListener('freeze', handleBackground);
      window.removeEventListener('pagehide', handleBackground);
      window.removeEventListener('pageshow', handlePageShow);
    };
  }, [closeLiveAudioContextNow, stopAllLiveOutputAudio, stopLiveStream]);

  useEffect(() => {
    return () => {
      stopLiveStream();
      closeLiveAudioContextNow();
    };
  }, [closeLiveAudioContextNow, stopLiveStream]);

  return {
    isStreamingLive,
    liveState,
    isLiveMuted,
    isAudioUnlockNeeded,
    liveDiagnostics,
    activeSpeaker,
    audioLevel,
    isVoiceDetected,
    startLiveStream,
    stopLiveStream,
    finishLiveTurn,
    getCapturedManualInputWavBase64,
    toggleLiveMute,
    interruptLivePlayback,
    setVoiceOutputMuted,
    commitLiveTurn,
    updateLiveTone,
    updateLiveGenders,
    updateLiveMemory,
    updateGatheringSpeaker,
    updateLiveDevConfig,
    acquireWakeLock,
    releaseWakeLock,
  };
}
