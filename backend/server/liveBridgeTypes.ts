import type { GoogleGenAI, LiveServerMessage } from '@google/genai';
import type { WebSocket } from 'ws';
import type { OpenGeminiTranscribeSessionFn } from './geminiTranscribeSttSession.ts';
import type {
  LiveBinaryAudioFrameInput,
  LiveBinaryAudioFrameTelemetry,
} from './httpSecurity.ts';
import type {
  LiveBinaryAudioCapability,
  LiveBinaryAudioIngestResult,
} from './unifiedLiveBridge.ts';
import type {
  ContextMessage,
  GatheringSpeakerProfile,
  GatheringSpeakerVoiceStatus,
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
  UncertainSpan,
} from './shared/types/translator.ts';
import type {
  GeminiTtsVoice,
  ServerDevConfig,
  SonioxTtsVoice,
} from './shared/utils/devSettings.ts';
import type {
  PolishOutcome,
  UsageSessionStats,
} from './shared/utils/usageTelemetry.ts';
import type {
  ClientPlaybackStateEvent,
  SanitizedAmbientUpdate,
  SanitizedGatheringSpeakerUpdate,
  SanitizedMemoryUpdate,
} from './shared/utils/liveProtocolLogic.ts';
import type {
  CompletedSonioxTurn,
  SonioxGeminiSlotConfig,
  SonioxSessionContextTracker,
  SonioxStreamMessage,
} from './shared/utils/sonioxLiveLogic.ts';
import type {
  SonioxLaneId,
  SpokenAudioTurnSequencer,
  SpokenOutputEchoTracker,
} from './shared/utils/sonioxDuplexLogic.ts';
import type {
  SonioxRegion,
  SonioxTtsTimestamps,
  SonioxTtsWebSocketClient,
} from './sonioxTtsClient.ts';
import type { SonioxEphemeralVoiceManager } from './sonioxVoiceCloneClient.ts';
import type {
  StreamLiveTextTranslationParams,
  StreamLiveTextTranslationResult,
  streamNativeSpeech,
  synthesizeNativeSpeech,
} from './translationService.ts';

export type GeminiLiveSession = Awaited<
  ReturnType<GoogleGenAI['live']['connect']>
>;

export interface LiveTurnLanguagePair {
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
}

export interface SonioxLiveSessionParams {
  direction: LiveDirection;
  partnerLang: PartnerLanguage;
  turnMode: 'manual' | 'auto';
  tone: ToneRegister;
  textOnly?: boolean;
  liveModel: LiveModelId;
  liveTts: LiveTtsBackend;
  liveStt?: LiveSttBackend;
  inputSampleRate?: 8000 | 16000;
  scenePreset?: LiveScenePreset;
  sessionGlossary?: string;
  pausePacing?: LivePausePacing;
  ambientNoisy?: boolean;
  enableSpeakerDiarization?: boolean;
  gatheringMode?: boolean;
  gatheringAutoClone?: boolean;
  voiceAutoMatch?: boolean;
  simultaneousSpeech?: boolean;
  outputIsolated?: boolean;
  enSpeakerGender: SpeakerGender;
  thSpeakerGender: SpeakerGender;
  enSpeakerName: string;
  thSpeakerName: string;
  /** Optional persistent saved Soniox cloned voice ID for the partner side. */
  enVoiceId?: string;
  /** Optional persistent saved Soniox cloned voice ID for the Thai side. */
  thVoiceId?: string;
  recentContext: ContextMessage[];
  speakerMemory: SpeakerMemory;
  partnerProfile?: PartnerProfile;
  devConfig?: Partial<ServerDevConfig>;
  /** Optional short telemetry session id passed from the WS gateway. */
  telemetrySid?: string;
}

export interface LiveGuardrailEvent {
  turnId?: number;
  reason: string;
  detail?: string;
  action: 'rejected' | 'fallback';
  targetLang?: LanguageCode;
  atMs?: number;
}

export interface LivePlaybackProgressEvent {
  turnId?: number;
  playedMs?: number;
  durationMs?: number;
  text?: string;
  characterIndex?: number;
  audioEnded?: boolean;
}

export interface LiveInputTranscriptMeta {
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
  provisional?: boolean;
  avgConfidence?: number;
  uncertainSpans?: UncertainSpan[];
  speakingRateWpm?: number;
  echoFiltered?: boolean;
  speakerId?: string;
  speakerLabel?: string;
  speakerColorIndex?: number;
  speakerVoiceStatus?: GatheringSpeakerVoiceStatus;
}

export interface LiveTurnCompleteMeta {
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
  echoFiltered?: boolean;
  avgConfidence?: number;
  uncertainSpans?: UncertainSpan[];
  speakingRateWpm?: number;
  speakerId?: string;
  speakerLabel?: string;
  speakerColorIndex?: number;
  speakerVoiceStatus?: GatheringSpeakerVoiceStatus;
  telemetry?: LiveTurnTelemetry;
}

export interface LiveDevConfigUpdateResult {
  appliedDevConfig: Partial<ServerDevConfig>;
  pendingRestartKeys: string[];
}

export interface LiveBargeInEvent {
  turnId?: number;
  sourceLang?: LanguageCode;
  text?: string;
}

export interface SonioxLiveBridgeController {
  readonly model: string;
  sendAudioBase64: (base64Pcm16k: string) => void;
  /** Zero-copy decoded PCM16LE ingestion; controllers without it fall back to `sendAudioBase64`. */
  sendAudioPcm16?: (
    pcm: Buffer,
    telemetry?: LiveBinaryAudioFrameTelemetry
  ) => void;
  /** Optional decoded PCM16LE buffer ingestion with KPA2 telemetry metadata. */
  sendAudioBuffer?: (
    pcm16LE: Buffer,
    telemetry?: LiveBinaryAudioFrameTelemetry
  ) => void;
  onActivityEnd: () => void;
  onAudioStreamEnd: () => void;
  onToneUpdate: (
    tone: ToneRegister
  ) => LiveDevConfigUpdateResult | void;
  onGenderUpdate: (
    enSpeakerGender: SpeakerGender,
    thSpeakerGender: SpeakerGender
  ) => LiveDevConfigUpdateResult | void;
  onVoiceOutputUpdate: (muted: boolean) => void;
  onContextSeed: (
    turns: ContextMessage[],
    options?: { replaceLiveTurns?: boolean }
  ) => void;
  onCancelPlayback: (turnId?: number) => void;
  onPlaybackState: (event: ClientPlaybackStateEvent) => void;
  onPlaybackProgress?: (event: LivePlaybackProgressEvent) => void;
  updatePartnerProfile?: (
    profile: PartnerProfile | null
  ) => LiveDevConfigUpdateResult | void;
  updateMemory?: (
    update: SanitizedMemoryUpdate
  ) => LiveDevConfigUpdateResult | void;
  updateAmbient?: (update: SanitizedAmbientUpdate) => void;
  updateGatheringSpeaker?: (update: SanitizedGatheringSpeakerUpdate) => void;
  updateDevConfig?: (
    overrides: Partial<ServerDevConfig>
  ) => LiveDevConfigUpdateResult;
  getAppliedDevConfig?: () => Partial<ServerDevConfig>;
  getSttRegion?: () => 'eu' | 'global' | null;
  /** Lightweight per-session usage counters for zero-PII telemetry summaries. */
  getUsageStats?: () => UsageSessionStats;
  /** Additive negotiated `binaryAudio=1` capability state (Track H). */
  readonly binaryAudio?: boolean;
  /** Additive KPA1/KPA2 capability metadata surfaced on the ready frame. */
  readonly binaryAudioCapability?: LiveBinaryAudioCapability;
  /** Ingests one client KPA1/KPA2 binary audio frame; absent on legacy controllers. */
  sendBinaryAudioFrame?: (
    frame: LiveBinaryAudioFrameInput
  ) => LiveBinaryAudioIngestResult;
  close: () => void;
}

export type UnifiedStreamTextTranslationFn = (
  params: StreamLiveTextTranslationParams
) => Promise<
  | StreamLiveTextTranslationResult
  | {
      producedOutput: boolean;
      fullText: string;
      model?: string;
      usedFallback?: boolean;
      ttftMs?: number | null;
      durationMs?: number;
    }
>;

export interface OpenGeminiLiveSessionParams {
  sessionParams: SonioxLiveSessionParams;
  slotConfig: SonioxGeminiSlotConfig;
  tone: ToneRegister;
  enSpeakerGender: SpeakerGender;
  thSpeakerGender: SpeakerGender;
  speakerMemory?: SpeakerMemory;
  scenePreset?: LiveScenePreset;
  recentContext?: ContextMessage[];
  allowModelFallback?: boolean;
  isAborted: () => boolean;
  onMessage: (message: LiveServerMessage) => void;
  onError: (err: ErrorEvent) => void;
  onClose: () => void;
}

export type OpenGeminiLiveSessionFn = (
  params: OpenGeminiLiveSessionParams
) => Promise<{ session: GeminiLiveSession; model: string }>;

export interface GatheringVoiceCloneClientOptions {
  baseUrl?: string;
  targetModel?: string;
  maxClones?: number;
  uploadTimeoutMs?: number;
  pollTimeoutMs?: number;
  pollIntervalMs?: number;
  deleteTimeoutMs?: number;
}

export type SonioxWebSocketFactory = (
  url: string,
  options: { headers: Record<string, string> }
) => WebSocket;


export interface LiveSttSessionHandlers {
  onMessage: (msg: SonioxStreamMessage) => void;
  onHealthEvent: (event: LiveHealthEvent) => void;
  onRuntimeError: (message: string) => void;
  onRuntimeClose: (code: number, reason: string) => void;
  onKeepaliveTick: () => void;
  isRouterIdle: () => boolean;
  isPlaybackOrAgentTextActive?: () => boolean;
  onBeforeAsrStallSwap: () => void;
  onBeforeSocketCommit: (
    reason:
      | 'asr_stall'
      | 'memory_refresh'
      | 'session_rotation'
      | 'periodic-session-refresh'
  ) => void;
  /** Called after a provider session rotation so the bridge can clear stale provisional state. */
  onSessionRotated?: () => void;
  /** Called when an unexpected drop triggers native/fresh STT reconnect recovery. */
  onSttReconnect?: () => void;
}

/**
 * Provider-neutral live STT session consumed by the unified bridge. Both Soniox
 * and Gemini Transcribe emit normalized token frames into the same lane/assembler
 * pipeline so downstream hygiene, echo guard, and translators stay unchanged.
 */
export interface LiveSttSession {
  readonly backend: LiveSttBackend;
  readonly region: SonioxRegion | null;
  assertPostHandshakeHealthy(): void;
  abortBeforeStart(): void;
  start(handlers: LiveSttSessionHandlers): void;
  updateAmbientNoisy(noisy: boolean): void;
  noteFinalAudioProcMs(finalAudioProcMs: number): void;
  getCurrentSttLagMs(): number;
  /** Optional processing lag against `total_audio_proc_ms` (advances during endpoints). */
  getCurrentProcessingLagMs?(): number;
  sendAudioBase64(
    base64Pcm: string,
    onPcmSent?: (pcm: Buffer, now: number) => void
  ): void;
  /** Optional zero-copy PCM16LE transport path for already-decoded KPA1 buffers. */
  sendAudioPcm16?(
    pcm: Buffer,
    onPcmSent?: (pcm: Buffer, now: number) => void
  ): void;
  sendFinalize(): boolean;
  sendAgentText(text: string, endOfSegment: boolean): boolean;
  terminateActiveSocket(): void;
  scheduleMemoryRefresh(): void;
  /** Optional event-driven quiet-gap hook to rotate a due fresh STT stream immediately. */
  notifyTurnIdle?(): void;
  /** Optional loop-recovery hook to rotate a fresh STT stream as soon as the router is idle. */
  requestFreshRotation?(cause?: 'loop_recovery'): void;
  close(): void;
}

export interface ConnectUnifiedLiveBridgeOptions {
  apiKey: string;
  geminiApiKey?: string;
  params: SonioxLiveSessionParams;
  /** Optional persistent saved Soniox cloned voice ID for the partner side. */
  enVoiceId?: string;
  /** Optional persistent saved Soniox cloned voice ID for the Thai side. */
  thVoiceId?: string;
  /** Optional short telemetry session id passed from the WS gateway. */
  telemetrySid?: string;
  /** Negotiated `binaryAudio=1` client capability; defaults to false. */
  binaryAudio?: boolean;
  isAborted: () => boolean;
  onInputTranscript: (
    text: string,
    turnId: number,
    meta?: LiveInputTranscriptMeta
  ) => void;
  onOutputTranscript: (
    text: string,
    turnId: number,
    langs?: LiveTurnLanguagePair,
    options?: { replaceText?: string }
  ) => void;
  onAudioChunk: (
    base64Pcm24k: string,
    turnId: number,
    targetLang?: LanguageCode
  ) => unknown;
  onTurnComplete: (
    empty: boolean | undefined,
    turnId: number,
    meta?: LiveTurnCompleteMeta
  ) => void;
  onTurnProgress?: (turnId: number) => void;
  onBargeIn?: (event: LiveBargeInEvent) => void;
  onHealthEvent?: (event: LiveHealthEvent) => void;
  onGuardrailEvent?: (event: LiveGuardrailEvent) => void;
  onTurnTelemetry?: (telemetry: LiveTurnTelemetry) => void;
  onGatheringSpeaker?: (speaker: GatheringSpeakerProfile) => void;
  onRuntimeError: (message: string) => void;
  onRuntimeClose: (code: number, reason: string) => void;
  /** Optional Gathering Mode overrides (defaults to `params.gatheringMode` / `params.gatheringAutoClone`). */
  gatheringMode?: boolean;
  gatheringAutoClone?: boolean;
  /** Optional preset voice auto-match override (defaults to `params.voiceAutoMatch`). */
  voiceAutoMatch?: boolean;
  /** Optional voice-cloning client options or injected manager for deterministic unit tests. */
  voiceCloneClientOptions?: GatheringVoiceCloneClientOptions;
  voiceManager?: SonioxEphemeralVoiceManager;
  /** Optional endpoint overrides for deterministic regional failover tests. */
  sttCandidateUrls?: string[];
  ttsCandidateUrls?: string[];
  /** Optional WebSocket factory for deterministic transport unit tests. */
  webSocketFactory?: SonioxWebSocketFactory;
  /** Optional timing & dependency overrides for deterministic unit tests. */
  sttConnectTimeoutMs?: number;
  sttVerifyTimeoutMs?: number;
  sttHedgeDelayMs?: number;
  sttPingIntervalMs?: number;
  sttStaleTimeoutMs?: number;
  sttAsrStallTimeoutMs?: number;
  sttRefreshIdleDelayMs?: number;
  sttMaxSessionMs?: number;
  provisionalThrottleMs?: number;
  maxSonioxWsBufferedBytes?: number;
  ttsConnectTimeoutMs?: number;
  ttsHedgeDelayMs?: number;
  ttsPingIntervalMs?: number;
  ttsStreamIdleTimeoutMs?: number;
  ttsPcmCoalesceMaxWaitMs?: number;
  manualFinalizeFallbackMs?: number;
  /** Optional `soniox-direct` coordinator timing overrides for deterministic unit tests. */
  trailingSettleMs?: number;
  maxSettleMs?: number;
  waitAfterEndMs?: number;
  manualFinalizeSettleMs?: number;
  manualFinalizeMaxSettleMs?: number;
  manualFinalizeWaitEmptyMs?: number;
  /** First-audio watchdog for simultaneous Soniox TTS clauses (default 1100ms). */
  simultaneousFirstAudioSealMs?: number;
  /** Idle-seal watchdog for open simultaneous Soniox TTS clauses (default 1800ms). */
  simultaneousContinuationIdleSealMs?: number;
  /** Bounded wait for a dispatched turn to rescue a mid-stream guardrail rejection. */
  midStreamRescueWaitMs?: number;
  /** Optional translator & TTS overrides for deterministic unit tests. */
  streamTextTranslation?: UnifiedStreamTextTranslationFn;
  streamNativeSpeech?: typeof streamNativeSpeech;
  synthesizeFallbackSpeech?: typeof synthesizeNativeSpeech;
  openGeminiSession?: OpenGeminiLiveSessionFn;
  /** Optional deterministic seam for Gemini Transcribe Live 1 STT sessions. */
  openGeminiTranscribeSession?: OpenGeminiTranscribeSessionFn;
  geminiSttMaxSessionMs?: number;
  geminiSttRotationLeadMs?: number;
  /** Optional availability check for Gemini streaming TTS & cross-provider Gemini fallback. */
  canUseGeminiFallback?: () => boolean;
}

export interface DispatchedLiveTurnTask {
  turn: CompletedSonioxTurn;
  turnId: number;
  langs: LiveTurnLanguagePair;
  lane?: SonioxLaneId;
  cleanedOriginal: string;
  mtInputText: string;
  alignedUncertainSpans?: UncertainSpan[];
  gatheringSpeakerId?: string;
  gatheringSpeakerProfile?: GatheringSpeakerProfile;
  enqueuedAt: number;
  sttLagMs: number;
}

/**
 * Shared spine services exposed by `unifiedLiveBridge.ts` to whichever
 * `LiveTurnTranslator` executor is active for the session.
 */
export interface LiveTranslatorHost {
  readonly params: SonioxLiveSessionParams;
  readonly gatheringMode: boolean;
  readonly isClosedOrAborted: () => boolean;
  readonly getIsTextOnly: () => boolean;
  readonly getTone: () => ToneRegister;
  readonly getEnSpeakerGender: () => SpeakerGender;
  readonly getThSpeakerGender: () => SpeakerGender;
  readonly getSpeakerMemory: () => SpeakerMemory;
  readonly getSessionGlossary: () => string;
  readonly getScenePreset: () => LiveScenePreset;
  readonly getDevConfig: () => ServerDevConfig;
  readonly getDevOverrides: () => Partial<ServerDevConfig>;
  readonly getSttRegion: () => SonioxRegion;
  readonly resolveGeminiVoiceOverride: (
    targetLang: LanguageCode
  ) => GeminiTtsVoice | undefined;
  readonly resolveSonioxVoiceOverride: (
    targetLang: LanguageCode
  ) => SonioxTtsVoice | undefined;
  /** Ephemeral Face-to-Face cloned voice UUID for the source speaker language, if ready. */
  resolveFaceToFaceClonedVoice?: (
    sourceLang: LanguageCode
  ) => string | undefined;
  /** Whether acoustic Soniox preset voice auto-match is enabled for this session. */
  readonly voiceAutoMatch?: boolean;
  /** Acoustic-matched Face-to-Face Soniox preset voice for the source speaker language, if locked. */
  resolveFaceToFaceMatchedVoice?: (
    sourceLang: LanguageCode
  ) => string | undefined;
  readonly getEffectiveSpeakerMemory: () => SpeakerMemory;
  readonly getKnownCopyThroughTerms: () => string[];
  /** True when Simultaneous Speech is enabled, in auto turn mode, Soniox-direct/polish, echo-safe, and not in echo cooldown. */
  readonly isSimultaneousSpeechActive?: () => boolean;
  readonly getGatheringSpeakerProfile: (
    speakerId: string
  ) => GatheringSpeakerProfile | undefined;
  readonly hasActiveOrPendingClonedVoices: () => boolean;
  readonly contextTracker: SonioxSessionContextTracker;
  readonly audioSequencer: SpokenAudioTurnSequencer;
  readonly echoTracker: SpokenOutputEchoTracker;
  /** Pushes TTS audio through the shared sequencer, preserving optional TTS timestamps. */
  readonly emitAudio?: (
    turnId: number,
    chunk: string,
    timestamps?: SonioxTtsTimestamps
  ) => void;
  readonly getOrCreateSonioxTtsClient: () => SonioxTtsWebSocketClient;
  readonly getExistingSonioxTtsClient: () => SonioxTtsWebSocketClient | null;
  readonly setTurnLanguages: (
    turnId: number,
    langs: LiveTurnLanguagePair
  ) => void;
  readonly getTurnLanguages: (
    turnId: number
  ) => LiveTurnLanguagePair | undefined;
  readonly mergeTurnMeta: (
    turnId: number,
    patch: Partial<LiveTurnCompleteMeta>
  ) => void;
  readonly emitOutputTranscript: (text: string, turnId: number) => void;
  readonly replaceOutputTranscript?: (text: string, turnId: number) => void;
  readonly getCurrentSttLagMs?: () => number;
  readonly getCurrentProcessingLagMs?: () => number;
  readonly setFinalOutputText: (
    turnId: number,
    text: string,
    hadAudibleAudio: boolean
  ) => void;
  readonly emitTurnComplete: (
    empty: boolean | undefined,
    turnId: number
  ) => void;
  readonly emitTurnProgress: (turnId: number) => void;
  readonly emitHealthEvent: (event: LiveHealthEvent) => void;
  readonly emitGuardrailEvent: (event: LiveGuardrailEvent) => void;
  readonly getPartnerProfile: () => PartnerProfile | undefined;
  readonly sendAgentText: (text: string, endOfSegment: boolean) => void;
  readonly attachTurnTelemetry: (
    turnId: number,
    patch: Partial<LiveTurnTelemetry>
  ) => void;
  readonly emitTurnTelemetry: (telemetry: LiveTurnTelemetry) => void;
  /** Internal server-only polish outcome tracking; never exposed on the wire contract. */
  readonly noteTurnPolishOutcome?: (
    turnId: number,
    outcome: PolishOutcome
  ) => void;
  /** Internal server-only early simultaneous TTS clause seal counter. */
  readonly noteTurnClauseSeal?: (turnId: number) => void;
  /** Internal server-only STT repetition-loop notification for stream rotation. */
  readonly noteSttRepetitionLoop?: (
    lane: SonioxLaneId,
    turnId: number,
    options?: { inputLoop?: boolean }
  ) => void;
  /** Internal server-only request to finalize the current STT turn after an input loop. */
  readonly requestSttFinalizeForLoop?: (
    lane: SonioxLaneId,
    turnId: number
  ) => void;
  readonly emitRuntimeError: (message: string) => void;
  readonly reportProviderAuthOrConfigError: (
    err: unknown,
    provider: 'gemini' | 'anthropic' | 'openrouter'
  ) => void;
  readonly isTurnAudioCancelled: (turnId: number) => boolean;
  readonly markTurnAudioCancelled: (turnId: number) => void;
  readonly unmarkTurnAudioCancelled?: (turnId: number) => void;
  readonly pruneCancelledTurnIds: () => void;
  readonly clearClientPlaybackDeadline: () => void;
  readonly resolveLangPairForLane: (
    lane?: SonioxLaneId
  ) => LiveTurnLanguagePair | undefined;
  readonly reserveLaneFirstAudioBarrier: (targetLang: LanguageCode) => {
    prevBarrier: Promise<void>;
    markReady: () => void;
  };
}

/**
 * Shared pluggable executor contract implemented by:
 * - `LlmTurnTranslator` (`gemini-4-helium`, `gemini-4-neon`, `claude-haiku-5-5`, `gpt-6-luna-fast`)
 * - `SonioxDirectTurnTranslator` (`soniox-direct`)
 * - `GeminiLiveSlotTranslator` (`gemini-4-live`)
 */
export interface LiveTurnTranslator {
  readonly modelName: string;
  /** Optional pre-warm hook invoked in parallel with Soniox STT handshake (`gemini-4-live`). */
  startPrewarm?: () => void;
  /** Optional grace wait after STT connects (`gemini-4-live` in Auto Live). */
  awaitInitialPrewarmIfNeeded?: () => Promise<void>;
  /** Optional post-STT hook (e.g. pre-warm Soniox TTS or background Gemini pre-warm). */
  onSttConnected?: () => void;
  /** Optional hook when a fresh STT stream replaces the old one (`asr_stall` / proactive refresh). */
  onSttStreamReset?: (
    reason: 'asr_stall' | 'periodic-session-refresh'
  ) => void;
  /** Optional raw Soniox frame interceptor (`soniox-direct` segments original + translation tokens). */
  handleRawSttMessage?: (
    msg: SonioxStreamMessage,
    pushOriginalMessage: (originalMsg: SonioxStreamMessage) => void
  ) => void;
  /** Called whenever `SonioxLanguageLaneRouter` emits an unheld finalized `inputTranscript`. */
  onInputTranscriptEmitted?: (
    lane: SonioxLaneId,
    turnId: number,
    langs?: LiveTurnLanguagePair
  ) => void;
  /** Called when the committed input transcript for a turn is detected as a repetition loop. */
  onInputRepetitionLoop?: (
    lane: SonioxLaneId,
    turnId: number,
    text: string
  ) => void;
  /** Called when `SonioxLanguageLaneRouter` drops an utterance as speaker echo. */
  onEchoDropped?: (lane: SonioxLaneId, turnId: number) => void;
  /** Called when a lane has no pending ASR text or active coalesced turn. */
  onLaneIdle?: (lane: SonioxLaneId) => void;
  /** Called when shared input hygiene / oscillation breaker drops a completed turn before translation. */
  onTurnDropped?: (lane: SonioxLaneId | undefined, turnId: number) => void;
  /** Translates & speaks a hygiene-validated completed turn. */
  onTurnDispatched: (task: DispatchedLiveTurnTask) => void;
  /** Called on keepalive tick to refresh client progress watchdogs for active/queued turns. */
  emitTurnProgressTick: () => void;
  onToneUpdate?: (tone: ToneRegister) => void;
  onGenderUpdate?: (
    enSpeakerGender: SpeakerGender,
    thSpeakerGender: SpeakerGender
  ) => void;
  onVoiceOutputUpdate?: (muted: boolean) => void;
  onContextSeed?: (
    turns: ContextMessage[],
    hadContextBefore: boolean,
    seeded: boolean
  ) => void;
  onMemoryUpdate?: (update: SanitizedMemoryUpdate) => void;
  onPartnerProfileUpdate?: (profile: PartnerProfile | null) => void;
  onPlaybackProgress?: (event: LivePlaybackProgressEvent) => void;
  onDevConfigUpdate?: (prev: ServerDevConfig, next: ServerDevConfig) => void;
  onCancelPlayback: (turnId?: number) => void;
  dispose: () => void;
}
