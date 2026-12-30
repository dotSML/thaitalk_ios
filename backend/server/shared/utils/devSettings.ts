export const DEV_SETTINGS_STORAGE_KEY = 'khuu_dev_settings_v1';

export const GEMINI_TTS_VOICES = [
  'Puck',
  'Charon',
  'Fenrir',
  'Orus',
  'Enceladus',
  'Iapetus',
  'Kore',
  'Aoede',
  'Zephyr',
  'Leda',
  'Callirrhoe',
  'Despina',
] as const;

export type GeminiTtsVoice = (typeof GEMINI_TTS_VOICES)[number];

export const SONIOX_TTS_VOICES = [
  'Adrian',
  'Daniel',
  'Emma',
  'Grace',
] as const;

export type SonioxTtsVoice = (typeof SONIOX_TTS_VOICES)[number];

export const DEV_TTS_VOICE_OPTIONS = [
  'auto',
  ...GEMINI_TTS_VOICES,
  ...SONIOX_TTS_VOICES,
] as const;

export type DevTtsVoiceOption = (typeof DEV_TTS_VOICE_OPTIONS)[number];

const GEMINI_TTS_VOICE_SET: ReadonlySet<string> = new Set(GEMINI_TTS_VOICES);
const SONIOX_TTS_VOICE_SET: ReadonlySet<string> = new Set(SONIOX_TTS_VOICES);
const DEV_TTS_VOICE_OPTION_SET: ReadonlySet<string> = new Set(
  DEV_TTS_VOICE_OPTIONS
);

export function isGeminiTtsVoice(value: unknown): value is GeminiTtsVoice {
  return typeof value === 'string' && GEMINI_TTS_VOICE_SET.has(value);
}

export function isSonioxTtsVoice(value: unknown): value is SonioxTtsVoice {
  return typeof value === 'string' && SONIOX_TTS_VOICE_SET.has(value);
}

export function isDevTtsVoiceOption(
  value: unknown
): value is DevTtsVoiceOption {
  return typeof value === 'string' && DEV_TTS_VOICE_OPTION_SET.has(value);
}

export interface ClientDevConfig {
  // Capture & Speech Gate (capture-gate)
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
  highPassCutoffHz: number;
  captureSampleRate: 'auto' | 16000 | 8000;
  captureNodeMode: 'auto' | 'worklet' | 'script-processor';
  whisperSafeMode: 'auto' | 'on' | 'off';
  speechGateIdleRmsMin: number;
  speechGateIdleFloorMult: number;
  speechGatePlaybackRmsMin: number;
  speechGateHangoverMs: number;
  speechGatePlaybackHangoverMs: number;
  speechGatePreRollMs: number;
  idleSilencePauseMs: number;
  manualReleaseDrainMs: number;

  // Full-Duplex, Echo Shield & Playback (duplex-playback)
  duplexMode: 'auto' | 'full-duplex' | 'half-duplex';
  echoDecayMinMs: number;
  echoDecayMaxMs: number;
  outputBusGain: number;
  ttsOnsetRampMs: number;
  bargeInFadeOutMs: number;
  playbackFirstBurstCushionMs: number;
  playbackUnderrunCushionMs: number;
  micStallTimeoutMs: number;
  inputHangTimeoutMs: number;
  simultaneousSpeakerDuckGain: number;
}

export const DEFAULT_CLIENT_DEV_CONFIG: Readonly<ClientDevConfig> = {
  echoCancellation: true,
  noiseSuppression: false,
  autoGainControl: false,
  highPassCutoffHz: 65,
  captureSampleRate: 'auto',
  captureNodeMode: 'auto',
  whisperSafeMode: 'auto',
  speechGateIdleRmsMin: 0.001,
  speechGateIdleFloorMult: 1.35,
  speechGatePlaybackRmsMin: 0.003,
  speechGateHangoverMs: 1900,
  speechGatePlaybackHangoverMs: 700,
  speechGatePreRollMs: 400,
  idleSilencePauseMs: 30000,
  manualReleaseDrainMs: 300,

  duplexMode: 'auto',
  echoDecayMinMs: 360,
  echoDecayMaxMs: 920,
  outputBusGain: 0.88,
  ttsOnsetRampMs: 20,
  bargeInFadeOutMs: 25,
  playbackFirstBurstCushionMs: 55,
  playbackUnderrunCushionMs: 55,
  micStallTimeoutMs: 6000,
  inputHangTimeoutMs: 20000,
  simultaneousSpeakerDuckGain: 0.62,
};

export interface ServerDevConfig {
  // Server ASR & Endpointing (server-asr)
  maxEndpointDelayMs: number;
  sonioxRegion: 'auto' | 'eu' | 'global';
  languageHintsStrict: 'auto' | 'on' | 'off';
  coalesceMaxMerges: number;
  coalesceConnectorMs: number;
  coalesceNumberMs: number;
  coalesceBilingualGraceMs: number;
  laneIdleFlushMs: number;
  asrMinConfidenceFloor: number;
  phantomFilterConfidence: number;
  enableRatePhantomGate: boolean;
  asrStallTimeoutMs: number;
  manualFinalizeFallbackMs: number;

  // Translation, LLM & Load Shedding (server-mt)
  geminiThinkingLevel: 'auto' | 'minimal' | 'low' | 'medium' | 'high';
  anthropicThinkingMode: 'auto' | 'disabled' | 'adaptive_low';
  geminiTemperature: number | null;
  maxContextTurns: number;
  rtfLoadSheddingEnabled: boolean;
  rtfShedThreshold: number;
  rtfShedQueueDepth: number;
  allowModelFallback: boolean;
  fastTrailingSettleMs: number;
  fastMaxSettleMs: number;
  fastPrefixGateEnabled: boolean;
  geminiLiveMaxTurns: number;
  geminiLiveTranslateModel: 'auto' | 'gemini-4-live-translate';

  // Server TTS & Voices (server-tts)
  streamingTtsMinBreakChars: number;
  streamingTtsThaiMaxChars: number;
  simultaneousMinStartChars: number;
  ttsPcmCoalesceMaxWaitMs: number;
  ttsVoiceEnToTh: DevTtsVoiceOption;
  ttsVoiceThToPartner: DevTtsVoiceOption;
  geminiTtsSlow: boolean;
  allowTtsFallback: boolean;

  // Server Echo, Barge-in & Gathering (server-echo-gathering)
  echoGuardEnabled: boolean;
  echoTailMs: number;
  echoDropMinScore: number;
  agentTextLookaheadMs: number;
  echoOscillationEnabled: boolean;
  bargeInEnabled: boolean;
  bargeInMinWords: number;
  bargeInMinChars: number;
  bargeInMaxEchoScore: number;
  splitOnSpeakerChange: 'auto' | 'on' | 'off';
  cloneMinSpeechMs: number;
  maxClonedSpeakers: number;
  emitTurnTelemetry: boolean;
}

export const DEFAULT_SERVER_DEV_CONFIG: Readonly<ServerDevConfig> = {
  maxEndpointDelayMs: 1500,
  sonioxRegion: 'auto',
  languageHintsStrict: 'auto',
  coalesceMaxMerges: 2,
  coalesceConnectorMs: 800,
  coalesceNumberMs: 750,
  coalesceBilingualGraceMs: 450,
  laneIdleFlushMs: 1500,
  asrMinConfidenceFloor: 0.32,
  phantomFilterConfidence: 0.72,
  enableRatePhantomGate: true,
  asrStallTimeoutMs: 12000,
  manualFinalizeFallbackMs: 3000,

  geminiThinkingLevel: 'auto',
  anthropicThinkingMode: 'auto',
  geminiTemperature: null,
  maxContextTurns: 3,
  rtfLoadSheddingEnabled: true,
  rtfShedThreshold: 1.0,
  rtfShedQueueDepth: 2,
  allowModelFallback: true,
  fastTrailingSettleMs: 90,
  fastMaxSettleMs: 320,
  fastPrefixGateEnabled: true,
  geminiLiveMaxTurns: 4,
  geminiLiveTranslateModel: 'auto',

  streamingTtsMinBreakChars: 24,
  streamingTtsThaiMaxChars: 48,
  simultaneousMinStartChars: 22,
  ttsPcmCoalesceMaxWaitMs: 50,
  ttsVoiceEnToTh: 'auto',
  ttsVoiceThToPartner: 'auto',
  geminiTtsSlow: false,
  allowTtsFallback: true,

  echoGuardEnabled: true,
  echoTailMs: 1800,
  echoDropMinScore: 0.55,
  agentTextLookaheadMs: 700,
  echoOscillationEnabled: true,
  bargeInEnabled: false,
  bargeInMinWords: 2,
  bargeInMinChars: 6,
  bargeInMaxEchoScore: 0.35,
  splitOnSpeakerChange: 'auto',
  cloneMinSpeechMs: 4500,
  maxClonedSpeakers: 6,
  emitTurnTelemetry: false,
};

export type DevSettingScope = 'client' | 'server';

export type ClientDevSettingSectionId = 'capture-gate' | 'duplex-playback';
export type ServerDevSettingSectionId =
  | 'server-asr'
  | 'server-mt'
  | 'server-tts'
  | 'server-echo-gathering';
export type DevSettingSectionId =
  | ClientDevSettingSectionId
  | ServerDevSettingSectionId;

export type DevSettingApplyMode = 'live' | 'stt-recycle' | 'next-start';

export type DevSettingControlKind =
  | 'number'
  | 'nullable-number'
  | 'boolean'
  | 'select';

export interface DevSettingSelectOption {
  value: string | number;
  label: string;
}

export interface DevSettingSectionSpec {
  id: DevSettingSectionId;
  scope: DevSettingScope;
  title: string;
  description: string;
}

export interface ClientDevSettingSpec<
  K extends keyof ClientDevConfig = keyof ClientDevConfig,
> {
  key: K;
  scope: 'client';
  section: ClientDevSettingSectionId;
  label: string;
  constantName: string;
  description: string;
  control: DevSettingControlKind;
  defaultValue: ClientDevConfig[K];
  min?: number;
  max?: number;
  step?: number;
  integer?: boolean;
  unit?: string;
  options?: readonly DevSettingSelectOption[];
  applyMode: DevSettingApplyMode;
}

export interface ServerDevSettingSpec<
  K extends keyof ServerDevConfig = keyof ServerDevConfig,
> {
  key: K;
  scope: 'server';
  section: ServerDevSettingSectionId;
  label: string;
  constantName: string;
  description: string;
  control: DevSettingControlKind;
  defaultValue: ServerDevConfig[K];
  min?: number;
  max?: number;
  step?: number;
  integer?: boolean;
  unit?: string;
  options?: readonly DevSettingSelectOption[];
  applyMode: DevSettingApplyMode;
}

export type DevSettingSpec = ClientDevSettingSpec | ServerDevSettingSpec;

export const DEV_SETTING_SECTIONS: readonly DevSettingSectionSpec[] = [
  {
    id: 'capture-gate',
    scope: 'client',
    title: 'Capture & Speech Gate',
    description:
      'Browser microphone constraints, high-pass filter, speech gate thresholds, hangover, and capture timing.',
  },
  {
    id: 'duplex-playback',
    scope: 'client',
    title: 'Full-Duplex, Echo Shield & Playback',
    description:
      'Duplex mode override, adaptive echo shield decay, output bus gain, jitter cushions, and client watchdogs.',
  },
  {
    id: 'server-asr',
    scope: 'server',
    title: 'Server ASR & Endpointing',
    description:
      'Soniox region routing, endpointing delay, turn coalescing windows, confidence floors, and phantom speech gates.',
  },
  {
    id: 'server-mt',
    scope: 'server',
    title: 'Translation, LLM & Load Shedding',
    description:
      'Thinking levels, Gemini temperature, context turns, RTF load shedding, Fast Live settle windows, and Gemini Live rotation.',
  },
  {
    id: 'server-tts',
    scope: 'server',
    title: 'Server TTS & Voices',
    description:
      'Streaming sentence chunk sizes, PCM frame coalescing, voice overrides, speaking pace, and TTS fallback policy.',
  },
  {
    id: 'server-echo-gathering',
    scope: 'server',
    title: 'Server Echo, Barge-in & Gathering',
    description:
      'Server-side echo rejection, confirmed-ASR barge-in thresholds, Gathering speaker splitting/cloning, and telemetry.',
  },
] as const;

const VOICE_SELECT_OPTIONS: readonly DevSettingSelectOption[] = [
  { value: 'auto', label: 'Auto (gender-matched)' },
  ...GEMINI_TTS_VOICES.map((voice) => ({
    value: voice,
    label: `${voice} (Gemini)`,
  })),
  ...SONIOX_TTS_VOICES.map((voice) => ({
    value: voice,
    label: `${voice} (Soniox)`,
  })),
];

const AUTO_ON_OFF_OPTIONS: readonly DevSettingSelectOption[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
];

const CLIENT_DEV_SPECS: readonly ClientDevSettingSpec[] = [
  // Capture & Speech Gate (capture-gate)
  {
    key: 'echoCancellation',
    scope: 'client',
    section: 'capture-gate',
    label: 'Browser Echo Cancellation (AEC)',
    constantName: 'getUserMedia.echoCancellation',
    description:
      'Requests hardware/OS acoustic echo cancellation on the microphone track.',
    control: 'boolean',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.echoCancellation,
    applyMode: 'next-start',
  },
  {
    key: 'noiseSuppression',
    scope: 'client',
    section: 'capture-gate',
    label: 'Browser Noise Suppression (NS)',
    constantName: 'getUserMedia.noiseSuppression',
    description:
      'Requests browser noise suppression on the mic track (off by default to preserve soft Thai tones).',
    control: 'boolean',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.noiseSuppression,
    applyMode: 'next-start',
  },
  {
    key: 'autoGainControl',
    scope: 'client',
    section: 'capture-gate',
    label: 'Browser Auto Gain Control (AGC)',
    constantName: 'getUserMedia.autoGainControl',
    description:
      'Requests browser automatic gain control (off by default to avoid pumping room noise).',
    control: 'boolean',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.autoGainControl,
    applyMode: 'next-start',
  },
  {
    key: 'highPassCutoffHz',
    scope: 'client',
    section: 'capture-gate',
    label: 'Speech High-Pass Cutoff',
    constantName: 'SPEECH_HPF_CUTOFF_HZ',
    description:
      'High-pass filter cutoff removing low-frequency rumble before resampling (0 bypasses HPF).',
    control: 'number',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.highPassCutoffHz,
    min: 0,
    max: 250,
    step: 5,
    integer: true,
    unit: 'Hz',
    applyMode: 'live',
  },
  {
    key: 'captureSampleRate',
    scope: 'client',
    section: 'capture-gate',
    label: 'Upstream Sample Rate',
    constantName: 'resolveTargetCaptureSampleRate',
    description:
      'Overrides upstream PCM capture sample rate (auto chooses 8 kHz for narrowband Bluetooth, else 16 kHz).',
    control: 'select',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.captureSampleRate,
    options: [
      { value: 'auto', label: 'Auto (16 kHz / 8 kHz BT)' },
      { value: 16000, label: '16,000 Hz' },
      { value: 8000, label: '8,000 Hz' },
    ],
    applyMode: 'next-start',
  },
  {
    key: 'captureNodeMode',
    scope: 'client',
    section: 'capture-gate',
    label: 'Mic Capture Node Mode',
    constantName: 'forceScriptProcessor',
    description:
      'Selects AudioWorklet (20 ms frames) vs legacy ScriptProcessorNode capture path.',
    control: 'select',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.captureNodeMode,
    options: [
      { value: 'auto', label: 'Auto (Worklet w/ fallback)' },
      { value: 'worklet', label: 'AudioWorklet' },
      { value: 'script-processor', label: 'ScriptProcessor' },
    ],
    applyMode: 'next-start',
  },
  {
    key: 'whisperSafeMode',
    scope: 'client',
    section: 'capture-gate',
    label: 'Speech Gate Whisper-Safe Mode',
    constantName: 'LiveSpeechGate.whisperSafe',
    description:
      'Uses ultra-sensitive speech gate thresholds so quiet speech reaches Soniox (auto enables on Soniox sessions).',
    control: 'select',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.whisperSafeMode,
    options: AUTO_ON_OFF_OPTIONS,
    applyMode: 'live',
  },
  {
    key: 'speechGateIdleRmsMin',
    scope: 'client',
    section: 'capture-gate',
    label: 'Speech Gate Idle RMS Min',
    constantName: 'SPEECH_GATE_IDLE_RMS_MIN',
    description:
      'Minimum frame RMS required to open the speech gate while idle.',
    control: 'number',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.speechGateIdleRmsMin,
    min: 0.0003,
    max: 0.05,
    step: 0.0005,
    integer: false,
    applyMode: 'live',
  },
  {
    key: 'speechGateIdleFloorMult',
    scope: 'client',
    section: 'capture-gate',
    label: 'Speech Gate Idle Floor Multiplier',
    constantName: 'SPEECH_GATE_IDLE_FLOOR_MULT',
    description:
      'Multiplier above tracked ambient noise floor required to open the idle speech gate.',
    control: 'number',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.speechGateIdleFloorMult,
    min: 1.0,
    max: 4.0,
    step: 0.05,
    integer: false,
    unit: 'x',
    applyMode: 'live',
  },
  {
    key: 'speechGatePlaybackRmsMin',
    scope: 'client',
    section: 'capture-gate',
    label: 'Speech Gate Playback RMS Min',
    constantName: 'SPEECH_GATE_PLAYBACK_RMS_MIN',
    description:
      'Minimum frame RMS required to open the speech gate during TTS playback (barge-in sensitivity).',
    control: 'number',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.speechGatePlaybackRmsMin,
    min: 0.001,
    max: 0.08,
    step: 0.001,
    integer: false,
    applyMode: 'live',
  },
  {
    key: 'speechGateHangoverMs',
    scope: 'client',
    section: 'capture-gate',
    label: 'Speech Gate Idle Hangover',
    constantName: 'SPEECH_GATE_HANGOVER_MS',
    description:
      'How long the speech gate remains open after voice energy drops during normal listening.',
    control: 'number',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.speechGateHangoverMs,
    min: 300,
    max: 5000,
    step: 50,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'speechGatePlaybackHangoverMs',
    scope: 'client',
    section: 'capture-gate',
    label: 'Speech Gate Playback Hangover',
    constantName: 'SPEECH_GATE_PLAYBACK_HANGOVER_MS',
    description:
      'Shorter hangover while TTS audio is playing so trailing speaker leak closes promptly.',
    control: 'number',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.speechGatePlaybackHangoverMs,
    min: 150,
    max: 2500,
    step: 50,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'speechGatePreRollMs',
    scope: 'client',
    section: 'capture-gate',
    label: 'Speech Gate Pre-Roll Buffer',
    constantName: 'SPEECH_GATE_PRE_ROLL_MS',
    description:
      'Audio buffered before gate-open so initial consonants and soft syllables are never clipped.',
    control: 'number',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.speechGatePreRollMs,
    min: 0,
    max: 1200,
    step: 20,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'idleSilencePauseMs',
    scope: 'client',
    section: 'capture-gate',
    label: 'Idle Zero-PCM Silence Pause',
    constantName: 'IDLE_SILENCE_PAUSE_MS',
    description:
      'After continuous closed-gate silence on Soniox, pause zero-PCM keepalive streaming (0 disables pausing).',
    control: 'number',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.idleSilencePauseMs,
    min: 0,
    max: 60000,
    step: 1000,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'manualReleaseDrainMs',
    scope: 'client',
    section: 'capture-gate',
    label: 'Manual PTT Release Drain',
    constantName: 'MANUAL_RELEASE_DRAIN_MS',
    description:
      'Extra mic capture drain after releasing manual push-to-talk before signaling activity end.',
    control: 'number',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.manualReleaseDrainMs,
    min: 0,
    max: 800,
    step: 25,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },

  // Full-Duplex, Echo Shield & Playback (duplex-playback)
  {
    key: 'duplexMode',
    scope: 'client',
    section: 'duplex-playback',
    label: 'Duplex Mode Override',
    constantName: 'isFullDuplexLiveSession',
    description:
      'Forces full-duplex or half-duplex echo shielding instead of automatic AEC/model selection.',
    control: 'select',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.duplexMode,
    options: [
      { value: 'auto', label: 'Auto' },
      { value: 'full-duplex', label: 'Force Full-Duplex' },
      { value: 'half-duplex', label: 'Force Half-Duplex' },
    ],
    applyMode: 'live',
  },
  {
    key: 'echoDecayMinMs',
    scope: 'client',
    section: 'duplex-playback',
    label: 'Echo Shield Decay Min',
    constantName: 'ECHO_DECAY_MIN_MS',
    description:
      'Minimum post-playback echo shield hold duration in half-duplex mode.',
    control: 'number',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.echoDecayMinMs,
    min: 0,
    max: 1500,
    step: 20,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'echoDecayMaxMs',
    scope: 'client',
    section: 'duplex-playback',
    label: 'Echo Shield Decay Max',
    constantName: 'ECHO_DECAY_MAX_MS',
    description:
      'Maximum post-playback echo shield hold duration before forcing release.',
    control: 'number',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.echoDecayMaxMs,
    min: 0,
    max: 3000,
    step: 20,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'outputBusGain',
    scope: 'client',
    section: 'duplex-playback',
    label: 'Live Output Bus Gain',
    constantName: 'FULL_DUPLEX_LIVE_SPEECH_GAIN',
    description:
      'Playback gain applied to translated live speech before the soft limiter.',
    control: 'number',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.outputBusGain,
    min: 0.2,
    max: 2.5,
    step: 0.05,
    integer: false,
    unit: 'x',
    applyMode: 'live',
  },
  {
    key: 'ttsOnsetRampMs',
    scope: 'client',
    section: 'duplex-playback',
    label: 'TTS Onset Volume Ramp',
    constantName: 'TTS_ONSET_RAMP_SEC',
    description:
      'Short fade-in ramp at TTS burst start so hardware AEC converges without clipping the first syllable.',
    control: 'number',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.ttsOnsetRampMs,
    min: 0,
    max: 600,
    step: 20,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'bargeInFadeOutMs',
    scope: 'client',
    section: 'duplex-playback',
    label: 'Barge-In Fade-Out',
    constantName: 'BARGE_IN_FADE_OUT_SEC',
    description:
      'Cross-fade ramp when cancelling active TTS playback on confirmed user barge-in.',
    control: 'number',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.bargeInFadeOutMs,
    min: 0,
    max: 300,
    step: 5,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'playbackFirstBurstCushionMs',
    scope: 'client',
    section: 'duplex-playback',
    label: 'Playback First-Burst Cushion',
    constantName: 'PLAYBACK_FIRST_BURST_CUSHION_MS',
    description:
      'Initial jitter cushion scheduled before playing the first PCM chunk of a new speech burst.',
    control: 'number',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.playbackFirstBurstCushionMs,
    min: 10,
    max: 500,
    step: 10,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'playbackUnderrunCushionMs',
    scope: 'client',
    section: 'duplex-playback',
    label: 'Playback Underrun Re-Cushion',
    constantName: 'PLAYBACK_UNDERRUN_CUSHION_MS',
    description:
      'Safety cushion re-applied when the playback queue runs dry mid-utterance.',
    control: 'number',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.playbackUnderrunCushionMs,
    min: 10,
    max: 300,
    step: 5,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'micStallTimeoutMs',
    scope: 'client',
    section: 'duplex-playback',
    label: 'Mic Pipeline Stall Timeout',
    constantName: 'AUDIO_PIPELINE_STALL_MS',
    description:
      'Watchdog threshold before triggering automatic microphone pipeline recovery.',
    control: 'number',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.micStallTimeoutMs,
    min: 2000,
    max: 30000,
    step: 500,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'inputHangTimeoutMs',
    scope: 'client',
    section: 'duplex-playback',
    label: 'Upstream Transcript Hang Timeout',
    constantName: 'INPUT_TRANSCRIPT_HANG_TIMEOUT_MS',
    description:
      'Time without upstream transcript response before flagging a stalled session.',
    control: 'number',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.inputHangTimeoutMs,
    min: 5000,
    max: 60000,
    step: 1000,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'simultaneousSpeakerDuckGain',
    scope: 'client',
    section: 'duplex-playback',
    label: 'Simultaneous Speaker Duck Gain',
    constantName: 'SIMULTANEOUS_SPEAKER_DUCK_GAIN',
    description:
      'Smooth speakerphone output ducking gain applied only while simultaneous TTS plays and the local speech gate is open (1.0 disables ducking).',
    control: 'number',
    defaultValue: DEFAULT_CLIENT_DEV_CONFIG.simultaneousSpeakerDuckGain,
    min: 0.35,
    max: 1.0,
    step: 0.05,
    integer: false,
    unit: 'x',
    applyMode: 'live',
  },
];

const SERVER_DEV_SPECS: readonly ServerDevSettingSpec[] = [
  // Server ASR & Endpointing (server-asr)
  {
    key: 'maxEndpointDelayMs',
    scope: 'server',
    section: 'server-asr',
    label: 'Soniox Max Endpoint Delay',
    constantName: 'SONIOX_MAX_ENDPOINT_DELAY_MS',
    description:
      'Maximum silence wait before Soniox emits an endpoint boundary (recycles STT socket when silent).',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.maxEndpointDelayMs,
    min: 500,
    max: 3000,
    step: 50,
    integer: true,
    unit: 'ms',
    applyMode: 'stt-recycle',
  },
  {
    key: 'sonioxRegion',
    scope: 'server',
    section: 'server-asr',
    label: 'Soniox STT/TTS Region',
    constantName: 'preferredSonioxRegion',
    description:
      'Pins Soniox upstream connections to EU or Global instead of automatic hedged routing.',
    control: 'select',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.sonioxRegion,
    options: [
      { value: 'auto', label: 'Auto (uses server SONIOX_REGION)' },
      { value: 'eu', label: 'EU' },
      { value: 'global', label: 'Global' },
    ],
    applyMode: 'next-start',
  },
  {
    key: 'languageHintsStrict',
    scope: 'server',
    section: 'server-asr',
    label: 'Strict Language Hints',
    constantName: 'useStrictLanguageHint',
    description:
      'auto = strict single-language hints for manual/directional streams, soft bilingual hints for Auto Live; on = force strict; off = allow all languages',
    control: 'select',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.languageHintsStrict,
    options: AUTO_ON_OFF_OPTIONS,
    applyMode: 'stt-recycle',
  },
  {
    key: 'coalesceMaxMerges',
    scope: 'server',
    section: 'server-asr',
    label: 'Auto-Turn Coalesce Max Merges',
    constantName: 'AUTO_TURN_COALESCE_MAX_MERGES',
    description:
      'Maximum fragmented ASR endpoints stitched into one turn (0 disables coalescing).',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.coalesceMaxMerges,
    min: 0,
    max: 5,
    step: 1,
    integer: true,
    applyMode: 'live',
  },
  {
    key: 'coalesceConnectorMs',
    scope: 'server',
    section: 'server-asr',
    label: 'Coalesce Trailing Connector Wait',
    constantName: 'AUTO_TURN_COALESCE_CONNECTOR_MS',
    description:
      'Wait window when an endpoint ends on a connector word or incomplete clause.',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.coalesceConnectorMs,
    min: 0,
    max: 2500,
    step: 50,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'coalesceNumberMs',
    scope: 'server',
    section: 'server-asr',
    label: 'Coalesce Number/List Wait',
    constantName: 'AUTO_TURN_COALESCE_NUMBER_MS',
    description:
      'Wait window when an utterance pauses mid-number, price, or list.',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.coalesceNumberMs,
    min: 0,
    max: 2500,
    step: 50,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'coalesceBilingualGraceMs',
    scope: 'server',
    section: 'server-asr',
    label: 'Coalesce Bilingual Grace Window',
    constantName: 'AUTO_TURN_COALESCE_BILINGUAL_GRACE_MS',
    description:
      'Grace hold for mixed-language utterances before committing separate turns.',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.coalesceBilingualGraceMs,
    min: 0,
    max: 2000,
    step: 50,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'laneIdleFlushMs',
    scope: 'server',
    section: 'server-asr',
    label: 'Language Lane Idle Flush',
    constantName: 'LANE_IDLE_FLUSH_MS',
    description:
      'Max idle time before flushing an uncommitted duplex language lane.',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.laneIdleFlushMs,
    min: 400,
    max: 4000,
    step: 50,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'asrMinConfidenceFloor',
    scope: 'server',
    section: 'server-asr',
    label: 'ASR Min Confidence Floor',
    constantName: 'ASR_MIN_CONFIDENCE_FLOOR',
    description:
      'Drops ultra-low-confidence auto-mode noise fragments below this average score (0 disables).',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.asrMinConfidenceFloor,
    min: 0,
    max: 0.75,
    step: 0.02,
    integer: false,
    applyMode: 'live',
  },
  {
    key: 'phantomFilterConfidence',
    scope: 'server',
    section: 'server-asr',
    label: 'Phantom Hallucination Confidence Gate',
    constantName: 'PHANTOM_FILTER_CONFIDENCE',
    description:
      'Confidence threshold below which known ASR phantom phrases are suppressed (0 disables).',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.phantomFilterConfidence,
    min: 0,
    max: 0.95,
    step: 0.02,
    integer: false,
    applyMode: 'live',
  },
  {
    key: 'enableRatePhantomGate',
    scope: 'server',
    section: 'server-asr',
    label: 'Short-Turn Speech Rate Phantom Gate',
    constantName: 'isShortTurnRatePhantom',
    description:
      'Filters physically impossible ultra-fast hallucinated transcripts on short turns (<2s).',
    control: 'boolean',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.enableRatePhantomGate,
    applyMode: 'live',
  },
  {
    key: 'asrStallTimeoutMs',
    scope: 'server',
    section: 'server-asr',
    label: 'Deaf-ASR Stall Timeout',
    constantName: 'SONIOX_STT_ASR_STALL_TIMEOUT_MS',
    description:
      'Recycles the upstream Soniox STT socket if non-silent audio yields no tokens for this long.',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.asrStallTimeoutMs,
    min: 5000,
    max: 30000,
    step: 500,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'manualFinalizeFallbackMs',
    scope: 'server',
    section: 'server-asr',
    label: 'Manual Finalize Fallback Timeout',
    constantName: 'SONIOX_MANUAL_FINALIZE_FALLBACK_MS',
    description:
      'Fallback wait after manual PTT release if Soniox does not send an explicit finalize ack.',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.manualFinalizeFallbackMs,
    min: 800,
    max: 8000,
    step: 100,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },

  // Translation, LLM & Load Shedding (server-mt)
  {
    key: 'geminiThinkingLevel',
    scope: 'server',
    section: 'server-mt',
    label: 'Gemini Thinking Level',
    constantName: 'thinkingLevel',
    description:
      'Overrides Gemini reasoning effort for LLM live translation (auto uses each model preset default).',
    control: 'select',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.geminiThinkingLevel,
    options: [
      { value: 'auto', label: 'Auto (model default)' },
      { value: 'minimal', label: 'Minimal' },
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
    ],
    applyMode: 'live',
  },
  {
    key: 'anthropicThinkingMode',
    scope: 'server',
    section: 'server-mt',
    label: 'Anthropic Thinking Mode',
    constantName: 'anthropicThinkingMode',
    description:
      'Overrides Claude thinking configuration (auto uses model spec default).',
    control: 'select',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.anthropicThinkingMode,
    options: [
      { value: 'auto', label: 'Auto (model default)' },
      { value: 'disabled', label: 'Disabled' },
      { value: 'adaptive_low', label: 'Adaptive Low' },
    ],
    applyMode: 'live',
  },
  {
    key: 'geminiTemperature',
    scope: 'server',
    section: 'server-mt',
    label: 'Gemini Temperature',
    constantName: 'generationConfig.temperature',
    description:
      'Optional Gemini sampling temperature override (unset uses model default; ignored for Anthropic).',
    control: 'nullable-number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.geminiTemperature,
    min: 0,
    max: 1.5,
    step: 0.05,
    integer: false,
    applyMode: 'live',
  },
  {
    key: 'maxContextTurns',
    scope: 'server',
    section: 'server-mt',
    label: 'Max Context History Turns',
    constantName: 'LLM_CONTEXT_TURNS',
    description:
      'Number of recent conversation turns passed into live translation prompts (0 = stateless).',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.maxContextTurns,
    min: 0,
    max: 8,
    step: 1,
    integer: true,
    applyMode: 'live',
  },
  {
    key: 'rtfLoadSheddingEnabled',
    scope: 'server',
    section: 'server-mt',
    label: 'RTF Load Shedding',
    constantName: 'shouldShedLoad',
    description:
      'Temporarily trims thinking/context depth when real-time factor exceeds threshold under queue pressure.',
    control: 'boolean',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.rtfLoadSheddingEnabled,
    applyMode: 'live',
  },
  {
    key: 'rtfShedThreshold',
    scope: 'server',
    section: 'server-mt',
    label: 'RTF Load-Shed Threshold',
    constantName: 'RTF_SHED_THRESHOLD',
    description:
      'Rolling median real-time factor above which load shedding activates when queued turns pile up.',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.rtfShedThreshold,
    min: 0.5,
    max: 5.0,
    step: 0.1,
    integer: false,
    applyMode: 'live',
  },
  {
    key: 'rtfShedQueueDepth',
    scope: 'server',
    section: 'server-mt',
    label: 'RTF Load-Shed Queue Depth',
    constantName: 'RTF_SHED_QUEUE_DEPTH',
    description:
      'Minimum queued turns required alongside elevated RTF before load shedding engages.',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.rtfShedQueueDepth,
    min: 1,
    max: 6,
    step: 1,
    integer: true,
    applyMode: 'live',
  },
  {
    key: 'allowModelFallback',
    scope: 'server',
    section: 'server-mt',
    label: 'Allow LLM Model Fallback',
    constantName: 'allowFallback',
    description:
      'Permits falling back to a secondary LLM when the primary live model times out or errors.',
    control: 'boolean',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.allowModelFallback,
    applyMode: 'live',
  },
  {
    key: 'fastTrailingSettleMs',
    scope: 'server',
    section: 'server-mt',
    label: 'Soniox Direct Trailing Settle',
    constantName: 'FAST_TRANSLATION_TRAILING_SETTLE_MS',
    description:
      'Post-token settle delay in soniox-direct mode waiting for trailing translation tokens.',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.fastTrailingSettleMs,
    min: 0,
    max: 1500,
    step: 20,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'fastMaxSettleMs',
    scope: 'server',
    section: 'server-mt',
    label: 'Soniox Direct Max Settle',
    constantName: 'FAST_TRANSLATION_MAX_SETTLE_MS',
    description:
      'Hard cap on how long soniox-direct waits for trailing translated tokens after endpoint.',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.fastMaxSettleMs,
    min: 50,
    max: 3000,
    step: 50,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'fastPrefixGateEnabled',
    scope: 'server',
    section: 'server-mt',
    label: 'Soniox Direct Target-Script Gate',
    constantName: 'hasTargetScriptForFastRelease',
    description:
      'Delays early fast-mode TTS release until translated text matches the expected target script.',
    control: 'boolean',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.fastPrefixGateEnabled,
    applyMode: 'live',
  },
  {
    key: 'geminiLiveMaxTurns',
    scope: 'server',
    section: 'server-mt',
    label: 'Gemini Live Slot Max Turns',
    constantName: 'GEMINI_SESSION_MAX_TURNS',
    description:
      'Rotates native Gemini Live audio-to-audio slots after this many turns to keep latency fresh.',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.geminiLiveMaxTurns,
    min: 1,
    max: 20,
    step: 1,
    integer: true,
    applyMode: 'live',
  },
  {
    key: 'geminiLiveTranslateModel',
    scope: 'server',
    section: 'server-mt',
    label: 'Gemini Live Translate Model',
    constantName: 'DEFAULT_GEMINI_LIVE_TRANSLATE_MODEL',
    description:
      'Default dedicated Live Translate endpoint; opt in to gemini-4-live-translate only for release validation (never overrides temperature on 4-live).',
    control: 'select',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.geminiLiveTranslateModel,
    options: [
      { value: 'auto', label: 'Gemini 3.5 Live Translate Preview (Default)' },
      { value: 'gemini-4-live-translate', label: 'Gemini 4 Live Translate (Opt-in)' },
    ],
    applyMode: 'next-start',
  },

  // Server TTS & Voices (server-tts)
  {
    key: 'streamingTtsMinBreakChars',
    scope: 'server',
    section: 'server-tts',
    label: 'Streaming TTS Min Break Chars',
    constantName: 'STREAMING_TTS_APPEND_MIN_BREAK_CHARS',
    description:
      'Minimum buffered characters before splitting a sentence boundary into streaming TTS.',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.streamingTtsMinBreakChars,
    min: 4,
    max: 120,
    step: 2,
    integer: true,
    applyMode: 'live',
  },
  {
    key: 'streamingTtsThaiMaxChars',
    scope: 'server',
    section: 'server-tts',
    label: 'Streaming TTS Thai Max Chars',
    constantName: 'STREAMING_TTS_THAI_MAX_CHARS',
    description:
      'Maximum Thai characters buffered before forcing a chunk flush when no punctuation appears.',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.streamingTtsThaiMaxChars,
    min: 12,
    max: 160,
    step: 4,
    integer: true,
    applyMode: 'live',
  },
  {
    key: 'simultaneousMinStartChars',
    scope: 'server',
    section: 'server-tts',
    label: 'Simultaneous Start Chars',
    constantName: 'DEFAULT_SIMULTANEOUS_MIN_START_CHARS',
    description:
      'Minimum finalized translation characters before starting a simultaneous mid-utterance TTS clause (or earlier clause punctuation).',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.simultaneousMinStartChars,
    min: 8,
    max: 80,
    step: 2,
    integer: true,
    unit: 'chars',
    applyMode: 'live',
  },
  {
    key: 'ttsPcmCoalesceMaxWaitMs',
    scope: 'server',
    section: 'server-tts',
    label: 'TTS PCM Coalesce Max Wait',
    constantName: 'STREAM_TTS_PCM_COALESCE_MAX_WAIT_MS',
    description:
      'Maximum wait to batch small upstream TTS PCM chunks before emitting a WebSocket audio frame.',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.ttsPcmCoalesceMaxWaitMs,
    min: 10,
    max: 250,
    step: 5,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'ttsVoiceEnToTh',
    scope: 'server',
    section: 'server-tts',
    label: 'TTS Voice Override (Partner → TH)',
    constantName: 'ttsVoiceEnToTh',
    description:
      'Overrides the TTS voice when speaking Thai output (matched to active Gemini/Soniox TTS backend).',
    control: 'select',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.ttsVoiceEnToTh,
    options: VOICE_SELECT_OPTIONS,
    applyMode: 'live',
  },
  {
    key: 'ttsVoiceThToPartner',
    scope: 'server',
    section: 'server-tts',
    label: 'TTS Voice Override (TH → Partner)',
    constantName: 'ttsVoiceThToPartner',
    description:
      'Overrides the TTS voice when speaking English/Estonian output (matched to active backend).',
    control: 'select',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.ttsVoiceThToPartner,
    options: VOICE_SELECT_OPTIONS,
    applyMode: 'live',
  },
  {
    key: 'geminiTtsSlow',
    scope: 'server',
    section: 'server-tts',
    label: 'Gemini TTS Slow Pronunciation',
    constantName: 'buildNativeTtsStyle.slow',
    description:
      'Requests slower, clearer enunciation style on Gemini 3.8 TTS output.',
    control: 'boolean',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.geminiTtsSlow,
    applyMode: 'live',
  },
  {
    key: 'allowTtsFallback',
    scope: 'server',
    section: 'server-tts',
    label: 'Allow TTS Backend Fallback',
    constantName: 'allowTtsFallback',
    description:
      'Permits falling back to alternate TTS synthesis if the primary streaming TTS backend fails.',
    control: 'boolean',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.allowTtsFallback,
    applyMode: 'live',
  },

  // Server Echo, Barge-in & Gathering (server-echo-gathering)
  {
    key: 'echoGuardEnabled',
    scope: 'server',
    section: 'server-echo-gathering',
    label: 'Server Echo Guard',
    constantName: 'SpokenOutputEchoTracker',
    description:
      'Compares incoming ASR transcripts against recently spoken TTS outputs to drop playback echo.',
    control: 'boolean',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.echoGuardEnabled,
    applyMode: 'live',
  },
  {
    key: 'echoTailMs',
    scope: 'server',
    section: 'server-echo-gathering',
    label: 'Echo Tracker Tail Window',
    constantName: 'SpokenOutputEchoTracker.tailMs',
    description:
      'How long after playback ends an output utterance remains eligible for server echo matching.',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.echoTailMs,
    min: 200,
    max: 4000,
    step: 50,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'echoDropMinScore',
    scope: 'server',
    section: 'server-echo-gathering',
    label: 'Echo Drop Min Similarity Score',
    constantName: 'ECHO_DROP_MIN_SCORE',
    description:
      'Text overlap score at or above which an incoming transcript is dropped as playback echo.',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.echoDropMinScore,
    min: 0.25,
    max: 0.95,
    step: 0.05,
    integer: false,
    applyMode: 'live',
  },
  {
    key: 'echoOscillationEnabled',
    scope: 'server',
    section: 'server-echo-gathering',
    label: 'Echo Oscillation Breaker',
    constantName: 'detectEchoOscillation',
    description:
      'Detects and suppresses ping-pong translation feedback loops between languages.',
    control: 'boolean',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.echoOscillationEnabled,
    applyMode: 'live',
  },
  {
    key: 'agentTextLookaheadMs',
    scope: 'server',
    section: 'server-echo-gathering',
    label: 'Soniox agent_text Lookahead',
    constantName: 'DEFAULT_AGENT_TEXT_LOOKAHEAD_MS',
    description:
      'Lead time ahead of confirmed speaker playout for Soniox agent_text echo-suppression pacing (Soniox recommends 500-1000 ms).',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.agentTextLookaheadMs,
    min: 80,
    max: 1200,
    step: 50,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'bargeInEnabled',
    scope: 'server',
    section: 'server-echo-gathering',
    label: 'Confirmed-ASR Barge-In',
    constantName: 'confirmedAsrBargeIn',
    description:
      'Opt-in: cancels active TTS playback when confirmed non-echo user speech is transcribed. Leave off to queue overlapping speakers behind the current translation.',
    control: 'boolean',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.bargeInEnabled,
    applyMode: 'live',
  },
  {
    key: 'bargeInMinWords',
    scope: 'server',
    section: 'server-echo-gathering',
    label: 'Barge-In Min Words',
    constantName: 'BARGE_IN_MIN_WORDS',
    description:
      'Minimum word count in a confirmed non-echo transcript to trigger playback barge-in.',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.bargeInMinWords,
    min: 1,
    max: 6,
    step: 1,
    integer: true,
    applyMode: 'live',
  },
  {
    key: 'bargeInMinChars',
    scope: 'server',
    section: 'server-echo-gathering',
    label: 'Barge-In Min Chars',
    constantName: 'BARGE_IN_MIN_CHARS',
    description:
      'Minimum compact character count (especially for Thai) to trigger playback barge-in.',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.bargeInMinChars,
    min: 2,
    max: 24,
    step: 1,
    integer: true,
    applyMode: 'live',
  },
  {
    key: 'bargeInMaxEchoScore',
    scope: 'server',
    section: 'server-echo-gathering',
    label: 'Barge-In Max Echo Score',
    constantName: 'BARGE_IN_MAX_ECHO_SCORE',
    description:
      'Rejects barge-in cancellation if incoming text matches recent TTS output at or above this score.',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.bargeInMaxEchoScore,
    min: 0.1,
    max: 0.7,
    step: 0.05,
    integer: false,
    applyMode: 'live',
  },
  {
    key: 'splitOnSpeakerChange',
    scope: 'server',
    section: 'server-echo-gathering',
    label: 'Split Turn on Speaker Change',
    constantName: 'splitOnSpeakerChange',
    description:
      'Commits the current turn immediately when Soniox diarization detects a new speaker.',
    control: 'select',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.splitOnSpeakerChange,
    options: AUTO_ON_OFF_OPTIONS,
    applyMode: 'live',
  },
  {
    key: 'cloneMinSpeechMs',
    scope: 'server',
    section: 'server-echo-gathering',
    label: 'Voice Clone Min Speech',
    constantName: 'GATHERING_CLONE_MIN_SPEECH_MS',
    description:
      'Minimum accumulated clean speech before auto-cloning a speaker voice in Gathering Mode.',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.cloneMinSpeechMs,
    min: 2000,
    max: 15000,
    step: 250,
    integer: true,
    unit: 'ms',
    applyMode: 'live',
  },
  {
    key: 'maxClonedSpeakers',
    scope: 'server',
    section: 'server-echo-gathering',
    label: 'Max Cloned Speakers',
    constantName: 'GATHERING_MAX_CLONED_SPEAKERS',
    description:
      'Caps how many Gathering speakers may be voice-cloned in a session (0 disables cloning, max 6).',
    control: 'number',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.maxClonedSpeakers,
    min: 0,
    max: 6,
    step: 1,
    integer: true,
    applyMode: 'next-start',
  },
  {
    key: 'emitTurnTelemetry',
    scope: 'server',
    section: 'server-echo-gathering',
    label: 'Emit Server Turn Telemetry',
    constantName: 'emitTurnTelemetry',
    description:
      'Attaches per-turn STT lag, TTFT, RTF, and drop-reason metrics to live server messages (auto-enabled when HUD is shown).',
    control: 'boolean',
    defaultValue: DEFAULT_SERVER_DEV_CONFIG.emitTurnTelemetry,
    applyMode: 'live',
  },
];

export const DEV_SETTING_SPECS: readonly DevSettingSpec[] = [
  ...CLIENT_DEV_SPECS,
  ...SERVER_DEV_SPECS,
];

const CLIENT_SPEC_BY_KEY = new Map<keyof ClientDevConfig, ClientDevSettingSpec>(
  CLIENT_DEV_SPECS.map((spec) => [spec.key, spec])
);

const SERVER_SPEC_BY_KEY = new Map<keyof ServerDevConfig, ServerDevSettingSpec>(
  SERVER_DEV_SPECS.map((spec) => [spec.key, spec])
);

export const SERVER_STT_RECYCLE_KEYS: ReadonlySet<keyof ServerDevConfig> =
  new Set<keyof ServerDevConfig>([
    'maxEndpointDelayMs',
    'languageHintsStrict',
  ]);

export const SERVER_SLOT_ROTATE_KEYS: ReadonlySet<keyof ServerDevConfig> =
  new Set<keyof ServerDevConfig>(['ttsVoiceEnToTh', 'ttsVoiceThToPartner']);

export const SERVER_SESSION_ONLY_KEYS: ReadonlySet<keyof ServerDevConfig> =
  new Set<keyof ServerDevConfig>([
    'sonioxRegion',
    'maxClonedSpeakers',
    'geminiLiveTranslateModel',
  ]);

export const CLIENT_SESSION_ONLY_KEYS: ReadonlySet<keyof ClientDevConfig> =
  new Set<keyof ClientDevConfig>([
    'echoCancellation',
    'noiseSuppression',
    'autoGainControl',
    'captureSampleRate',
    'captureNodeMode',
  ]);

export interface SanitizeDevConfigOptions {
  stripDefaults?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const NUMERIC_ROUND_SCALE = 10_000;

type SanitizedSpecValue =
  | { valid: true; value: boolean | number | string | null }
  | { valid: false };

function clampNumericValue(
  value: number,
  min: number,
  max: number,
  integer: boolean
): number {
  const clamped = Math.max(min, Math.min(max, value));
  const rounded = integer
    ? Math.round(clamped)
    : Math.round(clamped * NUMERIC_ROUND_SCALE) / NUMERIC_ROUND_SCALE;
  return rounded === 0 ? 0 : rounded;
}

function parseBoundedSpecNumber(
  spec: DevSettingSpec,
  rawValue: unknown
): SanitizedSpecValue {
  if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
    return { valid: false };
  }
  const min = spec.min ?? -Infinity;
  const max = spec.max ?? Infinity;
  return {
    valid: true,
    value: clampNumericValue(rawValue, min, max, Boolean(spec.integer)),
  };
}

function sanitizeSpecValue(
  spec: DevSettingSpec,
  rawValue: unknown
): SanitizedSpecValue {
  switch (spec.control) {
    case 'boolean':
      return typeof rawValue === 'boolean'
        ? { valid: true, value: rawValue }
        : { valid: false };
    case 'number':
      return parseBoundedSpecNumber(spec, rawValue);
    case 'nullable-number': {
      if (rawValue === null) {
        return { valid: true, value: null };
      }
      return parseBoundedSpecNumber(spec, rawValue);
    }
    case 'select': {
      if (!spec.options) return { valid: false };
      for (const opt of spec.options) {
        if (rawValue === opt.value) {
          return { valid: true, value: opt.value };
        }
      }
      return { valid: false };
    }
  }
}

function sanitizeKnownSpecFields<Config extends object>(
  raw: Record<string, unknown>,
  specs: readonly Extract<DevSettingSpec, { key: keyof Config }>[]
): Partial<Config> {
  const out: Partial<Config> = {};
  const writable = out as Record<string, unknown>;
  for (const spec of specs) {
    const key = spec.key as string;
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const parsed = sanitizeSpecValue(spec, raw[key]);
    if (!parsed.valid) continue;
    writable[key] = parsed.value;
  }
  return out;
}

function stripDefaultSpecFields<Config extends object>(
  out: Partial<Config>,
  specs: readonly Extract<DevSettingSpec, { key: keyof Config }>[],
  defaults: Readonly<Config>
): void {
  const writable = out as Record<string, unknown>;
  for (const spec of specs) {
    if (
      Object.prototype.hasOwnProperty.call(out, spec.key) &&
      writable[spec.key as string] === defaults[spec.key]
    ) {
      delete writable[spec.key as string];
    }
  }
}

export function sanitizeClientDevConfig(
  raw: unknown,
  options?: SanitizeDevConfigOptions
): Partial<ClientDevConfig> {
  if (!isPlainObject(raw)) return {};
  const out = sanitizeKnownSpecFields<ClientDevConfig>(raw, CLIENT_DEV_SPECS);

  // Cross-field invariant when both bounds are specified
  if (
    out.echoDecayMinMs !== undefined &&
    out.echoDecayMaxMs !== undefined &&
    out.echoDecayMaxMs < out.echoDecayMinMs
  ) {
    out.echoDecayMaxMs = out.echoDecayMinMs;
  }

  if (options?.stripDefaults) {
    stripDefaultSpecFields(
      out,
      CLIENT_DEV_SPECS,
      DEFAULT_CLIENT_DEV_CONFIG
    );
  }

  return out;
}

export function sanitizeServerDevConfig(
  raw: unknown,
  options?: SanitizeDevConfigOptions
): Partial<ServerDevConfig> {
  if (!isPlainObject(raw)) return {};
  const out = sanitizeKnownSpecFields<ServerDevConfig>(raw, SERVER_DEV_SPECS);

  // Cross-field invariants when both fields in a pair are specified
  if (
    out.streamingTtsMinBreakChars !== undefined &&
    out.streamingTtsThaiMaxChars !== undefined &&
    out.streamingTtsThaiMaxChars < out.streamingTtsMinBreakChars
  ) {
    out.streamingTtsThaiMaxChars = out.streamingTtsMinBreakChars;
  }

  if (
    out.fastTrailingSettleMs !== undefined &&
    out.fastMaxSettleMs !== undefined &&
    out.fastMaxSettleMs < out.fastTrailingSettleMs
  ) {
    out.fastMaxSettleMs = out.fastTrailingSettleMs;
  }

  if (options?.stripDefaults) {
    stripDefaultSpecFields(
      out,
      SERVER_DEV_SPECS,
      DEFAULT_SERVER_DEV_CONFIG
    );
  }

  return out;
}

function resolveMinMaxPair<Config extends object>(
  resolved: Config,
  sanitized: Partial<Config>,
  minKey: keyof Config,
  maxKey: keyof Config
): void {
  const minValue = resolved[minKey];
  const maxValue = resolved[maxKey];
  if (typeof minValue !== 'number' || typeof maxValue !== 'number') return;
  if (maxValue < minValue) {
    if (sanitized[maxKey] !== undefined && sanitized[minKey] === undefined) {
      (resolved as Record<keyof Config, unknown>)[minKey] = maxValue;
    } else {
      (resolved as Record<keyof Config, unknown>)[maxKey] = minValue;
    }
  }
}

export function resolveClientDevConfig(
  overrides?: Partial<ClientDevConfig>
): ClientDevConfig {
  const sanitized = sanitizeClientDevConfig(overrides);
  const resolved: ClientDevConfig = {
    ...DEFAULT_CLIENT_DEV_CONFIG,
    ...sanitized,
  };

  resolveMinMaxPair(
    resolved,
    sanitized,
    'echoDecayMinMs',
    'echoDecayMaxMs'
  );

  return resolved;
}

export function resolveServerDevConfig(
  overrides?: Partial<ServerDevConfig>
): ServerDevConfig {
  const sanitized = sanitizeServerDevConfig(overrides);
  const resolved: ServerDevConfig = {
    ...DEFAULT_SERVER_DEV_CONFIG,
    ...sanitized,
  };

  resolveMinMaxPair(
    resolved,
    sanitized,
    'streamingTtsMinBreakChars',
    'streamingTtsThaiMaxChars'
  );
  resolveMinMaxPair(
    resolved,
    sanitized,
    'fastTrailingSettleMs',
    'fastMaxSettleMs'
  );

  return resolved;
}

export interface DevSettingsState {
  enabled: boolean;
  showHud: boolean;
  client: Partial<ClientDevConfig>;
  server: Partial<ServerDevConfig>;
}

export const DEFAULT_DEV_SETTINGS_STATE: Readonly<DevSettingsState> = {
  enabled: false,
  showHud: false,
  client: {},
  server: {},
};

function createEmptyDevSettingsState(): DevSettingsState {
  return {
    enabled: false,
    showHud: false,
    client: {},
    server: {},
  };
}

export function sanitizeDevSettingsState(raw: unknown): DevSettingsState {
  if (!isPlainObject(raw)) {
    return createEmptyDevSettingsState();
  }
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : false,
    showHud: typeof raw.showHud === 'boolean' ? raw.showHud : false,
    client: sanitizeClientDevConfig(raw.client, { stripDefaults: true }),
    server: sanitizeServerDevConfig(raw.server, { stripDefaults: true }),
  };
}

export function loadDevSettings(): DevSettingsState {
  if (typeof window === 'undefined') {
    return createEmptyDevSettingsState();
  }
  try {
    const raw = window.localStorage.getItem(DEV_SETTINGS_STORAGE_KEY);
    if (!raw) return createEmptyDevSettingsState();
    const parsed: unknown = JSON.parse(raw);
    return sanitizeDevSettingsState(parsed);
  } catch {
    return createEmptyDevSettingsState();
  }
}

export function saveDevSettings(state: DevSettingsState): void {
  if (typeof window === 'undefined') return;
  try {
    const clean = sanitizeDevSettingsState(state);
    window.localStorage.setItem(
      DEV_SETTINGS_STORAGE_KEY,
      JSON.stringify(clean)
    );
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function countModifiedDevSettings(state: DevSettingsState): number {
  const client = sanitizeClientDevConfig(state.client, { stripDefaults: true });
  const server = sanitizeServerDevConfig(state.server, { stripDefaults: true });
  return Object.keys(client).length + Object.keys(server).length;
}

export function getEffectiveServerDevOverrides(
  state: DevSettingsState
): Partial<ServerDevConfig> {
  if (!state.enabled) {
    return {};
  }
  const overrides = sanitizeServerDevConfig(state.server, {
    stripDefaults: true,
  });
  if (state.showHud) {
    overrides.emitTurnTelemetry = true;
  }
  return overrides;
}

export function getEffectiveClientDevConfig(
  state: DevSettingsState
): ClientDevConfig {
  if (!state.enabled) {
    return { ...DEFAULT_CLIENT_DEV_CONFIG };
  }
  return resolveClientDevConfig(state.client);
}

export function exportDevSettingsJson(state: DevSettingsState): string {
  const client = sanitizeClientDevConfig(state.client, { stripDefaults: true });
  const server = sanitizeServerDevConfig(state.server, { stripDefaults: true });
  return JSON.stringify(
    {
      version: 1,
      client,
      server,
    },
    null,
    2
  );
}

export type DevSettingsImportResult =
  | {
      ok: true;
      client: Partial<ClientDevConfig>;
      server: Partial<ServerDevConfig>;
      appliedCount: number;
      ignoredKeys: string[];
    }
  | { ok: false; error: string };

const MAX_IMPORT_JSON_CHARS = 100_000;
const IGNORED_META_KEYS = new Set(['version', 'enabled', 'showHud']);

function finalizeImportedConfig(
  rawClient: Record<string, unknown>,
  rawServer: Record<string, unknown>,
  ignoredKeys: string[],
  keyPrefix: 'scoped' | 'flat'
): DevSettingsImportResult {
  const clientPrefix = keyPrefix === 'scoped' ? 'client.' : '';
  const serverPrefix = keyPrefix === 'scoped' ? 'server.' : '';

  const validatedClient = sanitizeClientDevConfig(rawClient, {
    stripDefaults: false,
  });
  for (const key of Object.keys(rawClient)) {
    if (!Object.prototype.hasOwnProperty.call(validatedClient, key)) {
      ignoredKeys.push(`${clientPrefix}${key}`);
    }
  }

  const validatedServer = sanitizeServerDevConfig(rawServer, {
    stripDefaults: false,
  });
  for (const key of Object.keys(rawServer)) {
    if (!Object.prototype.hasOwnProperty.call(validatedServer, key)) {
      ignoredKeys.push(`${serverPrefix}${key}`);
    }
  }

  const client = sanitizeClientDevConfig(validatedClient, {
    stripDefaults: true,
  });
  const server = sanitizeServerDevConfig(validatedServer, {
    stripDefaults: true,
  });

  return {
    ok: true,
    client,
    server,
    appliedCount: Object.keys(client).length + Object.keys(server).length,
    ignoredKeys,
  };
}

export function parseImportedDevSettingsJson(
  rawText: string
): DevSettingsImportResult {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return { ok: false, error: 'Please paste valid JSON settings.' };
  }
  if (rawText.length > MAX_IMPORT_JSON_CHARS) {
    return { ok: false, error: 'JSON payload is too large.' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: 'Invalid JSON syntax.' };
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, error: 'JSON root must be an object.' };
  }

  const ignoredKeys: string[] = [];
  const hasScopedEnvelope =
    Object.prototype.hasOwnProperty.call(parsed, 'client') ||
    Object.prototype.hasOwnProperty.call(parsed, 'server');

  let rawClient: Record<string, unknown> = {};
  let rawServer: Record<string, unknown> = {};

  if (hasScopedEnvelope) {
    if (
      Object.prototype.hasOwnProperty.call(parsed, 'client') &&
      parsed.client !== undefined
    ) {
      if (!isPlainObject(parsed.client)) {
        return { ok: false, error: '"client" must be a JSON object.' };
      }
      rawClient = parsed.client;
    }
    if (
      Object.prototype.hasOwnProperty.call(parsed, 'server') &&
      parsed.server !== undefined
    ) {
      if (!isPlainObject(parsed.server)) {
        return { ok: false, error: '"server" must be a JSON object.' };
      }
      rawServer = parsed.server;
    }

    for (const key of Object.keys(parsed)) {
      if (
        key !== 'client' &&
        key !== 'server' &&
        !IGNORED_META_KEYS.has(key)
      ) {
        ignoredKeys.push(key);
      }
    }

    return finalizeImportedConfig(rawClient, rawServer, ignoredKeys, 'scoped');
  }

  // Flat object fallback: partition known client/server keys cleanly
  for (const key of Object.keys(parsed)) {
    if (CLIENT_SPEC_BY_KEY.has(key as keyof ClientDevConfig)) {
      rawClient[key] = parsed[key];
    } else if (SERVER_SPEC_BY_KEY.has(key as keyof ServerDevConfig)) {
      rawServer[key] = parsed[key];
    } else if (!IGNORED_META_KEYS.has(key)) {
      ignoredKeys.push(key);
    }
  }

  return finalizeImportedConfig(rawClient, rawServer, ignoredKeys, 'flat');
}
