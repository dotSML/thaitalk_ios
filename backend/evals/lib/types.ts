import type {
  ContextMessage,
  LanguageCode,
  LiveModelId,
  LiveScenePreset,
  LiveTurnTelemetry,
  PartnerLanguage,
  SpeakerGender,
  SpeakerMemory,
  ToneRegister,
} from '../../server/shared/types/translator.ts';
import type { PartnerProfile } from '../../server/shared/utils/translationPrompts.ts';

export type EvalLang = 'en' | 'th' | 'et';
export type EvalTier = 'text' | 'live';
export type ProviderKeyName = 'gemini' | 'soniox' | 'anthropic' | 'openrouter';
export type ExpectedStatus =
  | 'translated'
  | 'noop_noise'
  | 'noop_same_language';

/** Raw case as authored in `evals/cases/*.jsonl`. */
export interface EvalCase {
  id: string;
  sourceLang: EvalLang;
  sourceText: string;
  references: string[];
  targetLang?: EvalLang;
  partnerLanguage?: PartnerLanguage;
  requiredTerms?: string[];
  forbiddenTerms?: string[];
  expectedStatus?: ExpectedStatus;
  tone?: ToneRegister;
  speakerGender?: SpeakerGender;
  enSpeakerGender?: SpeakerGender;
  thSpeakerGender?: SpeakerGender;
  enSpeakerName?: string;
  thSpeakerName?: string;
  tags?: string[];
  context?: ContextMessage[];
  speakerMemory?: SpeakerMemory;
  partnerProfile?: PartnerProfile;
  sessionGlossary?: string;
  scenePreset?: LiveScenePreset;
  audio?: string;
  notes?: string;
}

/** Case with defaults + derived direction resolved. */
export interface ResolvedEvalCase extends EvalCase {
  targetLang: EvalLang;
  partnerLanguage: PartnerLanguage;
  tone: ToneRegister;
  speakerGender: SpeakerGender;
  enSpeakerGender: SpeakerGender;
  thSpeakerGender: SpeakerGender;
  enSpeakerName: string;
  thSpeakerName: string;
  tags: string[];
  references: string[];
  context: ContextMessage[];
  requiredTerms: string[];
  forbiddenTerms: string[];
}

export type TextVariantKind = 'native' | 'polish' | 'llm-tts';

export interface EvalVariantInfo {
  id: string;
  tier: EvalTier;
  kind: TextVariantKind | 'live';
  label: string;
  stages: string;
  requiresKeys: ProviderKeyName[];
  /** API model id for text variants. */
  apiModelId?: string;
  /** Live model id for live tier variants. */
  liveModelId?: LiveModelId;
}

export interface TranslationAttemptResult {
  outputText: string;
  status?: string;
  modelUsed?: string;
  usedFallback?: boolean;
  ttftMs?: number | null;
  durationMs?: number;
  error?: {
    category:
      | 'guardrail'
      | 'config'
      | 'timeout'
      | 'provider_error'
      | 'missing_audio'
      | 'protocol_error'
      | 'unknown';
    message: string;
  };
  guardrailRejection?: { reason: string; detail?: string };
}

export interface DeterministicScoreResult {
  guardrail: { ok: boolean; reason?: string; detail?: string };
  statusMatched: boolean;
  exactReferenceMatch: boolean;
  chrF: number;
  requiredTerms: {
    total: number;
    matchedCount: number;
    missing: string[];
  };
  glossaryTerms: {
    total: number;
    matchedCount: number;
    missing: string[];
  };
  forbiddenTerms: { hits: string[] };
  scriptOk: boolean;
  genderParticle: { ok: boolean; expected: SpeakerGender; found: string[] };
  metaPhrase: { ok: boolean; hits: string[] };
  finnishLeakage: { ok: boolean; hits: string[] };
  /** Hard pass: guardrail + status + required terms + forbidden + script. */
  passed: boolean;
}

export interface JudgeScoreResult {
  model: string;
  accuracy: number;
  naturalness: number;
  toneFit: number;
  meaningPreserved: boolean;
  criticalError: boolean;
  issues: string[];
  rationale: string;
  passed: boolean;
}

export interface AsrScoreResult {
  referenceText: string;
  hypothesisText: string;
  normalizedExactMatch: boolean;
  wer: number | null;
  cer: number | null;
}

export interface LiveExtras {
  turnMode?: 'manual' | 'auto';
  inputTranscript?: string;
  outputTranscript?: string;
  inputConfidence?: number | null;
  uncertainSpanCount?: number;
  telemetry?: LiveTurnTelemetry;
  healthEvents?: Array<{
    code?: string;
    severity?: string;
    message?: string;
    detail?: string;
  }>;
  guardrailEvents?: Array<{
    reason?: string;
    detail?: string;
    action?: string;
    targetLang?: string;
  }>;
  errorEvents?: Array<{ error?: string; fatal?: boolean }>;
  audioChunksReceived?: number;
  firstAudioChunkMs?: number | null;
  turnCompleteEmpty?: boolean;
  wallClock?: {
    endOfSpeechToFirstOutputMs?: number | null;
    endOfSpeechToCompleteMs?: number | null;
  };
}

export interface CaseResult {
  caseId: string;
  variantId: string;
  tier: EvalTier;
  repeatIndex: number;
  sourceLang: EvalLang;
  targetLang: EvalLang;
  direction: string;
  tone: string;
  expectedStatus: string;
  tags: string[];
  attempt: TranslationAttemptResult;
  score: DeterministicScoreResult;
  judge?: JudgeScoreResult;
  judgeError?: string;
  asr?: AsrScoreResult;
  live?: LiveExtras;
  wallDurationMs: number;
}

export interface SkippedResult {
  caseId: string;
  variantId: string;
  reason: string;
}

export interface AggregateSummary {
  caseCount: number;
  errorCount: number;
  passedRate: number;
  guardrailRejectRate: number;
  requiredTermsRecall: number | null;
  glossaryRecall: number | null;
  forbiddenViolationCount: number;
  exactMatchRate: number;
  chrFMean: number;
  judgeMeanAccuracy: number | null;
  judgeCriticalErrorRate: number | null;
  judgePassedRate: number | null;
  durationP50Ms: number | null;
  durationP95Ms: number | null;
  ttftP50Ms: number | null;
  asrWerMean: number | null;
  asrCerMean: number | null;
  emptyTurnRate: number | null;
  e2eP50Ms: number | null;
  e2eP95Ms: number | null;
  firstAudioLatencyP50Ms: number | null;
}

export interface VariantAggregate extends AggregateSummary {
  variantId: string;
  errorCategories: Record<string, number>;
  judgeCount: number;
  judgeErrorCount: number;
  latencySampleCount: number;
  asrSampleCount: number;
  liveSampleCount: number;
  slices: {
    languagePair: Record<string, AggregateSummary>;
    direction: Record<string, AggregateSummary>;
    tone: Record<string, AggregateSummary>;
    tag: Record<string, AggregateSummary>;
  };
}

export interface RunMetadata {
  harnessVersion: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  gitSha: string | null;
  gitDirty: boolean | null;
  tier: EvalTier;
  datasetDir: string;
  datasetHash: string;
  caseCount: number;
  variants: EvalVariantInfo[];
  repeats: number;
  judge: {
    enabled: boolean;
    model: string | null;
    provider: 'gemini' | 'anthropic' | null;
    promptVersion: string;
  };
  live: {
    turnMode: 'manual' | 'auto';
    withTts: boolean;
    timeoutMs: number;
    trailingSilenceMs: number;
  } | null;
  flags: Record<string, string | number | boolean | null>;
  keyPresence: Record<ProviderKeyName, boolean>;
}

export interface RunReport {
  metadata: RunMetadata;
  results: CaseResult[];
  skipped: SkippedResult[];
  aggregates: Record<string, VariantAggregate>;
}

export interface CaseDelta {
  caseId: string;
  reasons: string[];
}

export interface VariantComparison {
  variantId: string;
  baselineCaseCount: number;
  currentCaseCount: number;
  metricDeltas: Record<string, number | null>;
  improved: CaseDelta[];
  regressed: CaseDelta[];
  addedCases: string[];
  removedCases: string[];
}

export interface CaseOutcomeAggregate {
  caseId: string;
  passed: boolean;
  anyError: boolean;
  errorCategories: string[];
  chrF: number;
  missingTerms: string[];
  judgeAccuracy: number | null;
  judgeCritical: boolean;
  hasJudge: boolean;
}

export interface BaselineComparison {
  baselinePath: string;
  currentReport: string;
  variants: VariantComparison[];
}

export type DirectionLabel =
  | 'en-to-th'
  | 'th-to-en'
  | 'et-to-th'
  | 'th-to-et';

export function directionFor(
  sourceLang: LanguageCode,
  targetLang: LanguageCode
): DirectionLabel {
  return `${sourceLang}-to-${targetLang === 'th' ? 'th' : targetLang === 'et' ? 'et' : 'en'}` as DirectionLabel;
}
