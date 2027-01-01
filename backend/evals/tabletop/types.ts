import type {
  LiveModelId,
  PartnerLanguage,
  SpeakerGender,
} from '../../server/shared/types/translator.ts';

export type TabletopLang = 'en' | 'th' | 'et';
export type TabletopSpeakerSide = 'near' | 'far';
export type TabletopAecBackend =
  | 'vpio_videoChat'
  | 'session_echoCancelledInput'
  | 'vpio_voiceChat'
  | 'none';
export type TabletopThermalState = 'nominal' | 'fair' | 'serious' | 'critical';
export type TabletopWireProtocol = 'kpa1' | 'kpa2';

export type TabletopSubcorpus =
  | 'fleurs'
  | 'thai_stress'
  | 'estonian_quantity'
  | 'erle_single_talk'
  | 'barge_in_double_talk'
  | 'gathering_f0';

export interface Kpa2FrameTelemetry {
  /** Quantized Silero VAD speech probability in [0, 1]. */
  sileroSpeechProb: number;
  /** Applied upward leveler gain in dB (0.25 dB quantization, [-32, +31.75]). */
  levelerGainDb: number;
  isPlaybackActive: boolean;
  isVpioConverged: boolean;
  isImpulseClamped: boolean;
}

export interface KpaDecodedFrame {
  protocol: TabletopWireProtocol;
  version: 1 | 2;
  sampleRate: 8000 | 16000;
  sequence: number;
  payloadBytes: number;
  pcm: Buffer;
  telemetry?: Kpa2FrameTelemetry;
}

export interface ThaiFiveToneTarget {
  setId: string;
  targetWord: string;
  distractors: string[];
}

export interface ThaiStopVoicingTarget {
  targetWord: string;
  category: 'voiced' | 'voiceless_unaspirated' | 'voiceless_aspirated';
  /** Expected /p, t/ confusable when checking /b, d/ -> /p, t/ voice-bar loss. */
  devoicedConfusable?: string;
  aspiratedConfusable?: string;
}

export interface EstonianQuantityTarget {
  pairId: string;
  expectedQuantity: 'Q1' | 'Q2' | 'Q3';
  targetForm: string;
  distractorForms: string[];
}

export interface TabletopPhoneticMeta {
  thaiFiveTone?: ThaiFiveToneTarget;
  thaiStopVoicing?: ThaiStopVoicingTarget;
  expectedThaiFinalParticles?: string[];
  estonianQuantity?: EstonianQuantityTarget;
  expectedFirstWord?: string;
}

export interface StageESessionFiles {
  processedWav: string;
  postVpioRawWav?: string;
  measurementRawWav?: string;
  ttsReferenceWav?: string;
}

export interface StageESessionHeader {
  type: 'session_header';
  schemaVersion: 1;
  sessionId: string;
  recordedAt: string;
  buildVersion: string;
  stageLabel: string;
  deviceModel?: string;
  iosVersion?: string;
  aecBackend: TabletopAecBackend;
  captureProfile?: string;
  sampleRateHz: 16000;
  dspDelayMs?: number;
  files: StageESessionFiles;
}

export interface StageETurnMarkerEvent {
  type: 'turn_marker';
  turnId: string;
  subcorpus: TabletopSubcorpus;
  lang: TabletopLang;
  partnerLang?: PartnerLanguage;
  side: TabletopSpeakerSide;
  asymmetryDb: number;
  ambientDba?: number;
  startMs: number;
  endMs: number;
  referenceText: string;
  hypothesisText?: string;
  speakerId?: string;
  expectedSpeakerGender?: SpeakerGender;
  groundTruthF0Hz?: number;
  expectedDbfs?: number;
  overlapOffsetMs?: number;
  phoneticMeta?: TabletopPhoneticMeta;
  sttLatencyMs?: number;
  e2eLatencyMs?: number;
}

export interface StageEAudioFrameEvent {
  type: 'audio_frame';
  seq: number;
  tsMs: number;
  rms: number;
  medRms?: number;
  sileroProb?: number;
  levelerGainDb?: number;
  isPlaybackActive: boolean;
  isVpioConverged?: boolean;
  isImpulseClamped?: boolean;
}

export interface StageETtsPlayoutEvent {
  type: 'tts_playout';
  turnId: string;
  ttsText: string;
  startedAtMs: number;
  endedAtMs: number;
  isQuietRoomSingleTalk?: boolean;
  adaptationWindowMs?: number;
  measureWindowMs?: number;
  phantomSttTokens?: string[];
}

export interface StageEBargeInDuckEvent {
  type: 'barge_in_duck';
  turnId: string;
  speechOnsetMs: number;
  duckAppliedMs: number;
  latencyMs: number;
  tier: 'A' | 'B';
}

export interface StageEEchoShieldEvent {
  type: 'echo_shield_event';
  tsMs: number;
  turnId?: string;
  halfDuplexFallbackEngaged: boolean;
  reason?: string;
}

export interface StageESystemSampleEvent {
  type: 'system_sample';
  tsMs: number;
  cpuPct: number;
  thermalState: TabletopThermalState;
}

export type StageETelemetryEvent =
  | StageESessionHeader
  | StageETurnMarkerEvent
  | StageEAudioFrameEvent
  | StageETtsPlayoutEvent
  | StageEBargeInDuckEvent
  | StageEEchoShieldEvent
  | StageESystemSampleEvent;

export type ManifestSourceMode = 'stereo_wav' | 'dual_mono_wavs' | 'mono_wav';

export interface TabletopManifestTurn {
  turnId: string;
  subcorpus: TabletopSubcorpus;
  lang: TabletopLang;
  partnerLang?: PartnerLanguage;
  side: TabletopSpeakerSide;
  asymmetryDb: number;
  ambientDba?: number;
  referenceText: string;
  durationMs?: number;
  sourceMode: ManifestSourceMode;
  /** Stereo 16 kHz PCM16 WAV: channel 0 = near owner, channel 1 = far partner. */
  stereoWav?: string;
  nearWav?: string;
  farWav?: string;
  monoWav?: string;
  ambientWav?: string;
  ambientGainDb?: number;
  ttsReferenceWav?: string;
  ttsText?: string;
  overlapOffsetMs?: number;
  isQuietRoomSingleTalk?: boolean;
  adaptationWindowMs?: number;
  measureWindowMs?: number;
  measurementRawWav?: string;
  postVpioRawWav?: string;
  speakerId?: string;
  expectedSpeakerGender?: SpeakerGender;
  groundTruthF0Hz?: number;
  expectedDbfs?: number;
  phoneticMeta?: TabletopPhoneticMeta;
  notes?: string;
}

export interface TabletopCorpusManifest {
  schemaVersion: 1;
  name: string;
  description?: string;
  sampleRateHz: 16000;
  buildVersion?: string;
  stageLabel?: string;
  aecBackend?: TabletopAecBackend;
  defaultLiveModel?: LiveModelId;
  defaultAmbientDba?: number;
  turns: TabletopManifestTurn[];
}

export interface IngestedSessionMetadata {
  sourceKind: 'stage_e_folder' | 'scripted_manifest';
  sourcePath: string;
  sessionId: string;
  recordedAt: string;
  buildVersion: string;
  stageLabel: string;
  aecBackend: TabletopAecBackend;
  deviceModel?: string;
  iosVersion?: string;
  captureProfile?: string;
  sampleRateHz: 16000;
  dspDelayMs?: number;
  defaultLiveModel?: LiveModelId;
}

export interface IngestedTabletopTurn {
  turnId: string;
  subcorpus: TabletopSubcorpus;
  lang: TabletopLang;
  partnerLang: PartnerLanguage;
  side: TabletopSpeakerSide;
  asymmetryDb: number;
  ambientDba: number | null;
  startMs: number;
  endMs: number;
  durationMs: number;
  referenceText: string;
  /** Pre-recorded hypothesis from JSONL (used in offline-only scoring mode). */
  recordedHypothesisText?: string;
  speakerId: string;
  expectedSpeakerGender?: SpeakerGender;
  groundTruthF0Hz?: number;
  expectedDbfs?: number;
  overlapOffsetMs?: number;
  isQuietRoomSingleTalk?: boolean;
  adaptationWindowMs?: number;
  measureWindowMs?: number;
  ttsText?: string;
  phoneticMeta?: TabletopPhoneticMeta;
  /** 16 kHz mono PCM16LE audio stream ready to packetize into 20 ms KPA1/KPA2 frames. */
  pcm16: Buffer;
  /** Optional post-VPIO raw 16 kHz mono PCM16LE (AEC output for ERLE denominator). */
  postVpioRawPcm16?: Buffer;
  /** Optional raw uncancelled measurement mic 16 kHz mono PCM16LE (ERLE numerator). */
  measurementRawPcm16?: Buffer;
  /** Optional TTS reference 16 kHz mono PCM16LE buffer. */
  ttsReferencePcm16?: Buffer;
  /** Optional per-20ms-frame KPA2 telemetry aligned to `pcm16`. */
  frameTelemetry?: Kpa2FrameTelemetry[];
  recordedSttLatencyMs?: number;
  recordedE2eLatencyMs?: number;
}

export interface IngestedTabletopSession {
  metadata: IngestedSessionMetadata;
  turns: IngestedTabletopTurn[];
  ttsPlayouts: StageETtsPlayoutEvent[];
  bargeInDucks: StageEBargeInDuckEvent[];
  echoShieldEvents: StageEEchoShieldEvent[];
  systemSamples: StageESystemSampleEvent[];
  /** Full-session raw/AEC PCM buffers when loaded from a Stage E folder. */
  sessionProcessedPcm16?: Buffer;
  sessionPostVpioRawPcm16?: Buffer;
  sessionMeasurementRawPcm16?: Buffer;
  sessionAudioFrames?: StageEAudioFrameEvent[];
  warnings: string[];
}

export interface GatheringTurnObservation {
  speakerId: string;
  estimatedF0Hz: number | null;
  groundTruthF0Hz: number | null;
  f0AbsErrorHz: number | null;
  inferredGender: SpeakerGender;
  expectedGender: SpeakerGender | null;
  genderCorrect: boolean | null;
  rmsDbfs: number | null;
  cleanDurationMs: number;
}

export interface TurnReplayObservation {
  turnId: string;
  subcorpus: TabletopSubcorpus;
  lang: TabletopLang;
  side: TabletopSpeakerSide;
  asymmetryDb: number;
  ambientDba: number | null;
  durationMs: number;
  expectedDbfs?: number;
  overlapOffsetMs: number | null;
  isQuietRoomSingleTalk: boolean;
  referenceText: string;
  hypothesisText: string;
  provisionalTexts: string[];
  outputText: string;
  inputConfidence: number | null;
  sttLatencyMs: number | null;
  e2eLatencyMs: number | null;
  bargeInReceived: boolean;
  guardrailRejectCount: number;
  echoLeakDetected: boolean;
  phantomTokens: string[];
  healthCodes: string[];
  error?: string;
  phoneticMeta?: TabletopPhoneticMeta;
  gathering?: GatheringTurnObservation;
}

export interface TabletopReplayResult {
  metadata: IngestedSessionMetadata;
  replayMode: 'live_ws' | 'offline_jsonl';
  wireProtocol: TabletopWireProtocol;
  liveModelId: LiveModelId;
  observations: TurnReplayObservation[];
  /** Wall-clock ms to harvest 6,000 ms clean voice-cloning audio per speaker (null if not reached). */
  voiceCloneHarvest6sMsBySpeaker: Record<string, number | null>;
  ttsPlayouts: StageETtsPlayoutEvent[];
  bargeInDucks: StageEBargeInDuckEvent[];
  echoShieldEvents: StageEEchoShieldEvent[];
  systemSamples: StageESystemSampleEvent[];
  erleSamples: Array<{
    turnId: string;
    erleDb: number;
    activeFrames: number;
    adaptationWindowMs: number;
    measureWindowMs: number;
  }>;
  warnings: string[];
}

export interface LangSideErrorBucket {
  lang: TabletopLang;
  side: TabletopSpeakerSide;
  asymmetryDb: number;
  ambientDba: number | null;
  metric: 'wer' | 'cer';
  turnCount: number;
  totalEdits: number;
  totalUnits: number;
  errorRate: number | null;
}

export interface TabletopMetricsSummary {
  /** Per-language and per-side error breakdown (WER for en/et, space-normalized CER for th). */
  perLangSide: LangSideErrorBucket[];
  nearErrorRateAt0Db: number | null;
  /** Near-side 0 dB error rate in quiet/clean conditions (ambientDba === null || ambientDba <= 45). */
  cleanSpeechErrorRate: number | null;
  farErrorRateAtMinus12Db: number | null;
  farErrorRateAtMinus18Db: number | null;
  /** Err_Far(-18 dB) - Err_Near(0 dB). */
  farSideAsymmetryDelta: number | null;

  /** Central Thai phonetic fidelity. */
  thaiFiveToneAccuracy: number | null;
  thaiFiveToneCount: number;
  thaiVoicedStopSurvival: number | null;
  thaiVoicedStopDevoicingRate: number | null;
  thaiVoicedStopCount: number;
  thaiFinalParticleRecallAtMinus12Db: number | null;
  thaiFinalParticleExpectedCount: number;
  thaiFinalParticleMatchedCount: number;

  /** Estonian Q1/Q2/Q3 quantity fidelity. */
  estonianQ2Q3Accuracy: number | null;
  estonianQ2Q3ErrorRate: number | null;
  estonianQ2Q3Count: number;

  /** Onset & short-turn survival. */
  firstSyllableDeletionRate: number | null;
  firstSyllableTurnCount: number;
  shortTurnDropRateAtMinus12Db: number | null;
  shortTurnCountAtMinus12Db: number;
  shortTurnDropRateAtMinus18Db: number | null;
  shortTurnCountAtMinus18Db: number;

  /** ERLE & echo-leak health. */
  singleTalkErleDb: number | null;
  erleIntervalCount: number;
  quietRoomEchoLeakRate: number | null;
  quietRoomTtsTurnCount: number;
  quietRoomEchoLeakCount: number;
  halfDuplexFallbackRate: number | null;
  halfDuplexFallbackEventCount: number;

  /** Double-talk barge-in & latency. */
  doubleTalkFirstWordSurvival: number | null;
  doubleTalkTurnCount: number;
  localTierADuckingLatencyP50Ms: number | null;
  localTierADuckingLatencyP95Ms: number | null;
  localTierADuckingCount: number;
  sttLatencyP50Ms: number | null;
  sttLatencyP95Ms: number | null;
  e2eLatencyP50Ms: number | null;
  e2eLatencyP95Ms: number | null;

  /** Gathering YIN F0 & voice-cloning harvest. */
  gatheringF0ValidCoverage: number | null;
  gatheringF0EligibleCount: number;
  gatheringF0MaeHz: number | null;
  gatheringGenderAccuracy: number | null;
  gatheringGenderCount: number;
  voiceCloneHarvest6sMedianMs: number | null;

  /** Client CPU, DSP latency, and thermal summary. */
  dspDelayMs: number | null;
  clientCpuMeanPct: number | null;
  clientCpuP95Pct: number | null;
  worstThermalState: TabletopThermalState | null;
  nominalThermalRate: number | null;
  systemSampleCount: number;
}

export type ShipGateStatus = 'PASS' | 'FAIL' | 'NA';

export interface ShipGateEvaluation {
  id: string;
  category: string;
  label: string;
  targetDescription: string;
  baselineValue: number | string | null;
  candidateValue: number | string | null;
  deltaFormatted: string;
  status: ShipGateStatus;
  reason?: string;
}

export type ScorecardVerdict = 'SHIP' | 'BLOCK' | 'INCOMPLETE';

export interface TabletopScorecard {
  schemaVersion: 1;
  generatedAt: string;
  metadata: IngestedSessionMetadata;
  replayMode: 'live_ws' | 'offline_jsonl';
  wireProtocol: TabletopWireProtocol;
  liveModelId: LiveModelId;
  metrics: TabletopMetricsSummary;
  gates: ShipGateEvaluation[];
  verdict: ScorecardVerdict;
  summaryCounts: {
    passed: number;
    failed: number;
    na: number;
  };
  warnings: string[];
}

export interface TabletopComparisonReport {
  schemaVersion: 1;
  generatedAt: string;
  baseline: {
    stageLabel: string;
    buildVersion: string;
    aecBackend: TabletopAecBackend;
    sessionId: string;
  };
  candidate: {
    stageLabel: string;
    buildVersion: string;
    aecBackend: TabletopAecBackend;
    sessionId: string;
  };
  gates: ShipGateEvaluation[];
  verdict: ScorecardVerdict;
  summaryCounts: {
    passed: number;
    failed: number;
    na: number;
  };
  /** Relative reduction in Far-Side (-18 dB) error rate: (base - cand) / base. */
  farSideRelativeErrorReduction: number | null;
  /** Relative reduction in Estonian Q2/Q3 error rate: (base - cand) / base. */
  estonianQ2Q3RelativeErrorReduction: number | null;
  /** Candidate ERLE minus Baseline ERLE in dB. */
  erleGainDb: number | null;
}
