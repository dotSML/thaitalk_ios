export type PartnerLanguage = 'en' | 'et';

export type LanguageCode = PartnerLanguage | 'th';

export type ToneRegister = 'couple' | 'casual' | 'polite';

export type LiveModelProvider =
  | 'soniox'
  | 'gemini'
  | 'anthropic'
  | 'openrouter'
  | 'apple';

export type LiveLlmProvider = Exclude<LiveModelProvider, 'soniox' | 'apple'>;

export type OpenRouterServiceTier =
  | 'default'
  | 'flex'
  | 'priority'
  | 'fast'
  | 'ultrafast';

export type LiveModelId =
  | 'soniox_sts_v6'
  | 'soniox_gemini_polish'
  | 'gemini_live_translate'
  | 'apple_offline'
  | 'soniox-direct'
  | 'gemini-live-1'
  | 'gemini-live-1-full'
  | 'gemini-live-duplex-1'
  /** @deprecated Legacy alias for `gemini-live-1`; accepted on input only. */
  | 'gemini-4-live'
  | 'gemini-4-helium'
  | 'gemini-4-neon'
  | 'claude-haiku-5-5'
  | 'gpt-6-luna-fast';

export type LiveLlmModelId =
  | 'gemini-4-helium'
  | 'gemini-4-neon'
  | 'claude-haiku-5-5'
  | 'gpt-6-luna-fast';

export type LiveTtsBackend = 'gemini-3.8-tts' | 'soniox-tts-rt-v2';

export type LiveSttBackend =
  | 'soniox-stt-rt-v6'
  | 'gemini-transcribe-live-1';

export type LivePipelineKind =
  | 'soniox-direct'
  | 'soniox-gemini-polish'
  | 'gemini-live-native'
  | 'gemini-live-native-full'
  | 'gemini-live-translate'
  | 'gemini-live-duplex'
  | 'llm-tts'
  | 'apple-offline';

export type ThaiPoliteParticle = 'khrap' | 'kha' | 'none';

export type ThaiSpeechRegister = 'polite' | 'casual' | 'formal';

export type RelationshipPreset = 'partner' | 'friend' | 'elder' | 'service';

export interface PartnerProfile {
  politeParticle: ThaiPoliteParticle;
  register: ThaiSpeechRegister;
  customGlossary: Record<string, string>;
  relationshipPreset?: RelationshipPreset;
}

export type LivePresetId = 'fast' | 'regular' | 'pro';

export type LiveThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

export type AnthropicThinkingMode = 'disabled' | 'adaptive_low';

export type SpeakerGender = 'male' | 'female' | 'neutral';

export type GatheringSpeakerVoiceStatus =
  | 'preset'
  | 'cloning'
  | 'cloned'
  | 'failed';

export interface GatheringSpeakerProfile {
  speakerId: string;
  label: string;
  customName?: string;
  gender: SpeakerGender;
  estimatedPitchHz?: number;
  geminiVoiceName: string;
  sonioxVoiceName: string;
  clonedVoiceId?: string;
  voiceStatus: GatheringSpeakerVoiceStatus;
  colorIndex: number;
  speechDurationMs: number;
}

export type LiveDirection =
  | 'auto'
  | 'en-to-th'
  | 'th-to-en'
  | 'et-to-th'
  | 'th-to-et';

export type LiveScenePreset =
  | 'everyday'
  | 'dining'
  | 'travel'
  | 'medical'
  | 'work';

export type LivePausePacing = 'fast' | 'normal' | 'relaxed';

export interface UncertainSpan {
  start: number;
  end: number;
  text: string;
  confidence: number;
  isEntityOrNumber?: boolean;
}

export type LiveHealthEventCode =
  | 'aec_off'
  | 'echo_leak'
  | 'narrowband_bt'
  | 'mic_clipping'
  | 'mic_low'
  | 'speaking_fast'
  | 'asr_stall'
  | 'rtf_shedding'
  | 'queue_busy'
  | 'model_fallback'
  | 'tts_fallback'
  | 'entity_mismatch'
  | 'guardrail_reject';

export interface LiveHealthEvent {
  code: LiveHealthEventCode;
  severity: 'info' | 'warn';
  message?: string;
  detail?: string;
  atMs?: number;
}

export interface AudioTrackDiagnostics {
  aecStatus: 'on' | 'off' | 'unknown';
  noiseSuppression: boolean | null;
  autoGainControl: boolean | null;
  sampleRateHz: number;
  channelCount: number;
  isBluetoothLabel: boolean;
  narrowbandDetected: boolean;
  outputLatencyMs: number | null;
}

export interface LiveTurnTelemetry {
  turnId?: number;
  sttBackend?: string;
  sttRegion?: 'eu' | 'global';
  sttLagMs?: number;
  turnDurationMs?: number;
  rawAvgConfidence?: number;
  calibratedConfidence?: number;
  mtModel?: string;
  mtUsedFallback?: boolean;
  mtTtftMs?: number;
  mtDurationMs?: number;
  ttsFirstAudioMs?: number;
  e2eMs?: number;
  rtf?: number;
  rollingMedianRtf?: number;
  shedLoad?: boolean;
  queueDepth?: number;
  dropReason?: string;
  guardrailRejectCount?: number;
  firstAudioLatencyMs?: number;
  engine?: string;
  engineSubMode?: string;
  simultaneousActive?: boolean;
  timestamp?: number;
}

export interface LiveDiagnosticsState {
  track: AudioTrackDiagnostics | null;
  snrDb: number | null;
  clippingRatio: number;
  micLowWarning: boolean;
  speakingRateWpm: number | null;
  speakingFastWarning: boolean;
  playbackUnderrunCount: number;
  rtfShedding: boolean;
  recoveryState:
    | 'none'
    | 'tap-to-unlock'
    | 'recovering-mic'
    | 'slow-translation'
    | 'queue-busy';
  lastHealthEvent: LiveHealthEvent | null;
  sessionModel?: string | null;
  sttBackend?: string | null;
  sttRegion?: 'eu' | 'global' | null;
  isFullDuplex?: boolean;
  duplexFallbackReason?: string | null;
  wsRttMs?: number | null;
  frameRms?: number;
  noiseFloor?: number;
  gateOpen?: boolean;
  shieldReason?: string | null;
  captureMode?: 'worklet' | 'script-processor' | null;
  activeSources?: number;
  playbackUnderrunGapMs?: number;
  reconnectAttempts?: number;
  clientTtftMs?: number | null;
  clientTtfaMs?: number | null;
  latestTurnTelemetry?: LiveTurnTelemetry | null;
  pendingServerRestartKeys?: string[];
  guardrailRejectCount?: number;
  echoGateSuppressedMs?: number;
  agentTextActive?: boolean;
  firstAudioLatencyMs?: number;
  captionFlickerRate?: number;
  wsReconnectCount?: number;
  activeEngine?: string;
  engineSubMode?: string;
  simultaneousActive?: boolean;
}

export interface TranslationResult {
  translation: string;
  phonetic: string;
  alternatives: string[];
  detectedSourceLang?: LanguageCode;
}

export interface ConversationTurn {
  id: string;
  speaker: LanguageCode;
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  originalText: string;
  translatedText: string;
  phonetic: string;
  alternatives: string[];
  tone: ToneRegister;
  timestamp: number;
  audioDataUrl?: string;
  uncertainSpans?: UncertainSpan[];
  avgConfidence?: number;
  speakerId?: string;
  speakerLabel?: string;
  speakerColorIndex?: number;
  speakerVoiceStatus?: GatheringSpeakerVoiceStatus;
  isGatheringTurn?: boolean;
  turnSeq?: number;
  segmentId?: string;
  backTranslation?: string;
}

export interface UserSettings {
  partnerLanguage: PartnerLanguage;
  enSpeakerName: string;
  thSpeakerName: string;
  enSpeakerGender: SpeakerGender;
  thSpeakerGender: SpeakerGender;
  defaultTone: ToneRegister;
  autoPlayAudio: boolean;
  showPhonetics: boolean;
  darkMode: boolean;
  liveModel: LiveModelId;
  liveTts: LiveTtsBackend;
  liveStt?: LiveSttBackend;
  scenePreset?: LiveScenePreset;
  sessionGlossary?: string;
  pausePacing?: LivePausePacing;
  simultaneousSpeech?: boolean;
  gatheringMode?: boolean;
  gatheringAutoClone?: boolean;
  voiceAutoMatch?: boolean;
  partnerProfile?: PartnerProfile;
}

export interface ContextMessage {
  speaker: LanguageCode;
  originalText: string;
  translatedText: string;
  speakerLabel?: string;
}

export interface LearnedCorrection {
  id: string;
  heard: string;
  meant: string;
  lang: LanguageCode;
}

export interface SpeakerMemory {
  vocabulary: string[];
  corrections: LearnedCorrection[];
}

