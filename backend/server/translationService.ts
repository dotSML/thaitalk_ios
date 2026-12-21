import { ThinkingLevel, Type } from '@google/genai';
import {
  buildNativeTranslationPrompt,
  buildNativeTranslationUserContent,
  cleanLiveTranscript,
  detectPrimaryLanguage,
  isForeignOrNoiseHallucination,
  parseTranslationResponse,
  resolveVoiceNameForGender,
} from './shared/utils/translationLogic.ts';
import { evaluateLiveOutputGate } from './liveOutputGate.ts';
import {
  auditThaiRegister,
  type RegisterAuditFinding,
} from './shared/utils/registerAudit.ts';
import type { PartnerProfile } from './shared/utils/translationPrompts.ts';
import type {
  AnthropicThinkingMode,
  ContextMessage,
  LanguageCode,
  LiveLlmProvider,
  LiveThinkingLevel,
  OpenRouterServiceTier,
  PartnerLanguage,
  SpeakerGender,
  SpeakerMemory,
  ToneRegister,
} from './shared/types/translator.ts';
import { assembleWavFromAudioParts } from './shared/utils/audioCodec.ts';
import {
  getLiveModelSpec,
  isLiveLlmModelId,
  resolveLoadShedLiveConfig,
} from './shared/utils/liveModels.ts';
import {
  resolveNativeTtsModel,
  resolveTtsTimeoutMs,
  safeParseJsonObject,
  shouldFallbackTranslationError,
  withAbortableTimeout,
  withTimeout,
} from './shared/utils/requestResilience.ts';
import { openAnthropicTextStream } from './anthropicClient.ts';
import { getGeminiBetaClient, getGeminiClient } from './geminiClient.ts';
import { openOpenRouterTextStream } from './openrouterClient.ts';

export class TranslationGuardrailError extends Error {
  readonly reason: string;
  readonly detail?: string;

  constructor(reason: string, detail?: string) {
    super(
      `Translation rejected by deterministic guardrail (${reason}${
        detail ? `: ${detail}` : ''
      }).`
    );
    this.name = 'TranslationGuardrailError';
    this.reason = reason;
    this.detail = detail;
  }
}

export const STRICT_TRANSLATION_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    status: {
      type: Type.STRING,
      enum: ['translated', 'noop_same_language', 'noop_noise'],
    },
    source_lang: { type: Type.STRING, enum: ['en', 'et', 'th', 'other'] },
    target_lang: { type: Type.STRING, enum: ['en', 'et', 'th'] },
    translation: { type: Type.STRING },
    phonetic: { type: Type.STRING },
    alternatives: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
    },
  },
  required: ['status', 'source_lang', 'target_lang', 'translation'],
} as const;

export const LIVE_POLISH_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    status: {
      type: Type.STRING,
      enum: ['translated', 'noop_same_language', 'noop_noise'],
    },
    translation: { type: Type.STRING },
  },
  required: ['status', 'translation'],
} as const;

interface SchemaLockedTranslationParseResult {
  status: 'translated' | 'noop_same_language' | 'noop_noise';
  translation: string;
  phonetic: string;
  alternatives: string[];
}

function parseSchemaLockedTranslationResponse(
  rawText: string
): SchemaLockedTranslationParseResult {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) {
    throw new Error('Empty translation response received from model.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    // Tolerate legacy mocked/model responses that omitted the wrapper status.
    const legacy = parseTranslationResponse(cleaned);
    return {
      status: 'translated',
      translation: legacy.translation,
      phonetic: legacy.phonetic,
      alternatives: legacy.alternatives,
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Translation response must be a JSON object.');
  }
  const obj = parsed as Record<string, unknown>;
  const rawStatus = obj.status;
  const status =
    rawStatus === 'noop_same_language' || rawStatus === 'noop_noise'
      ? rawStatus
      : 'translated';
  const translation =
    typeof obj.translation === 'string' ? obj.translation.trim() : '';
  if (status === 'translated' && !translation) {
    throw new Error('Translation response is missing the translation field.');
  }
  const phonetic = typeof obj.phonetic === 'string' ? obj.phonetic.trim() : '';
  const alternatives = Array.isArray(obj.alternatives)
    ? obj.alternatives
        .filter(
          (item): item is string =>
            typeof item === 'string' && item.trim().length > 0
        )
        .map((item) => item.trim())
        .slice(0, 3)
    : [];
  return {
    status,
    translation: status === 'translated' ? translation : '',
    phonetic,
    alternatives,
  };
}

/**
 * Schema-locked, guardrail-verified translation pass for HTTP translate,
 * voice-turn and live register polishing. Uses `gemini-3.5-flash-lite` with
 * `thinkingLevel: "minimal"` only; never freeform chat responses.
 */
export async function generateNativeTranslation(params: {
  text: string;
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
  partnerLanguage?: PartnerLanguage;
  tone: ToneRegister;
  speakerGender: SpeakerGender;
  contextHistory?: ContextMessage[];
  speakerMemory?: SpeakerMemory;
  partnerProfile?: Partial<PartnerProfile>;
  proMode?: boolean;
  /** Optional explicit model overrides (eval harness); defaults preserve env-based behavior. */
  primaryModel?: string;
  fallbackModel?: string;
  /** Optional override for the primary request timeout (defaults to 10s for REST). */
  primaryTimeoutMs?: number;
  /** When true, abort after the single primary attempt without fallback/retry cascades. */
  disableRetry?: boolean;
  /** Live register polish only needs status + translation; omit phonetic/alternatives/langs. */
  polishOnly?: boolean;
  signal?: AbortSignal;
  aiClient?: {
    models: {
      generateContent: (req: unknown) => Promise<{ text?: string }>;
    };
  };
}) {
  const ai = params.aiClient ?? getGeminiClient();
  const partnerLang: PartnerLanguage =
    params.partnerLanguage === 'et' ||
    params.sourceLang === 'et' ||
    params.targetLang === 'et'
      ? 'et'
      : 'en';
  const detected =
    params.sourceLang ?? detectPrimaryLanguage(params.text, partnerLang);
  const target: LanguageCode =
    params.targetLang ?? (detected === 'th' ? partnerLang : 'th');

  const systemInstruction = buildNativeTranslationPrompt({
    sourceLang: detected,
    targetLang: target,
    tone: params.tone,
    speakerGender: params.speakerGender,
    speakerMemory: params.speakerMemory,
    partnerProfile: params.partnerProfile,
  });

  // Strict schema-locked JSON response; never `thinkingBudget` on Gemini 3.x.
  const baseTranslationConfig = {
    systemInstruction,
    responseMimeType: 'application/json',
    responseSchema:
      params.polishOnly === true
        ? LIVE_POLISH_RESPONSE_SCHEMA
        : STRICT_TRANSLATION_RESPONSE_SCHEMA,
  };

  const envPrimaryModel = process.env.KHUU_TRANSLATION_MODEL?.trim();
  const primaryModel =
    params.primaryModel?.trim() || envPrimaryModel || 'gemini-3.5-flash-lite';
  const configuredFallbackModel =
    params.fallbackModel?.trim() ||
    process.env.KHUU_TRANSLATION_FALLBACK_MODEL?.trim();
  // Never default the REST fallback to the same model as the primary attempt:
  // a same-model fallback only retries the identical request and cannot recover
  // from model-specific outages/rate limits.
  const fallbackModel =
    configuredFallbackModel ||
    (primaryModel === 'gemini-4-helium'
      ? 'gemini-3.5-flash-lite'
      : 'gemini-4-helium');

  const runTranslation = async (
    model: string,
    contextHistory: ContextMessage[] | undefined,
    timeoutMs: number,
    timeoutMsg: string
  ) => {
    const response = await withAbortableTimeout(
      (abortSignal) =>
        ai.models.generateContent({
          model,
          contents: buildNativeTranslationUserContent({
            text: params.text,
            sourceLang: detected,
            targetLang: target,
            contextHistory,
          }),
          config: {
            ...baseTranslationConfig,
            abortSignal,
            thinkingConfig: {
              thinkingLevel: ThinkingLevel.MINIMAL,
            },
          },
        }),
      timeoutMs,
      timeoutMsg,
      params.signal
    );
    const parsed = parseSchemaLockedTranslationResponse(response.text ?? '');
    if (parsed.status === 'translated') {
      const verdict = evaluateLiveOutputGate({
        sourceText: params.text,
        outputText: parsed.translation,
        targetLang: target,
        sourceLang: detected,
        partnerLang: partnerLang,
        isFinal: true,
      });
      if (!verdict.ok) {
        throw new TranslationGuardrailError(
          verdict.reason ?? 'meta_commentary',
          verdict.detail
        );
      }
    }
    return parsed;
  };

  const primaryTimeoutMs =
    typeof params.primaryTimeoutMs === 'number' &&
    Number.isFinite(params.primaryTimeoutMs) &&
    params.primaryTimeoutMs > 0
      ? params.primaryTimeoutMs
      : 10000;
  let parsed: SchemaLockedTranslationParseResult;
  try {
    parsed = await runTranslation(
      primaryModel,
      params.contextHistory,
      primaryTimeoutMs,
      'Primary translation request timed out.'
    );
  } catch (primaryErr) {
    if (params.signal?.aborted) throw primaryErr;
    if (params.disableRetry) throw primaryErr;
    if (primaryErr instanceof TranslationGuardrailError) {
      // Fail-closed clean zero-history retry to avoid context poisoning.
      parsed = await runTranslation(
        primaryModel,
        undefined,
        8500,
        'Translation timed out — please try again.'
      );
    } else if (shouldFallbackTranslationError(primaryErr)) {
      try {
        parsed = await runTranslation(
          fallbackModel,
          params.contextHistory,
          8500,
          'Translation timed out — please try again.'
        );
      } catch (fallbackErr) {
        if (fallbackErr instanceof TranslationGuardrailError) {
          parsed = await runTranslation(
            fallbackModel,
            undefined,
            7500,
            'Translation timed out — please try again.'
          );
        } else {
          throw fallbackErr;
        }
      }
    } else {
      throw primaryErr;
    }
  }

  // Social-register auto-repair: audit Thai-target REST translations when a
  // relationship preset is set and allow at most ONE silent repair re-prompt
  // for serious register mismatches. Never runs without a preset.
  const relationshipPreset = params.partnerProfile?.relationshipPreset;
  const seriousAuditIssues = new Set([
    'maleFemaleParticle',
    'femaleMaleParticle',
    'missingPoliteEnding',
    'mixedGenderParticles',
  ]);
  if (
    parsed.status === 'translated' &&
    target === 'th' &&
    relationshipPreset &&
    parsed.translation
  ) {
    const auditInput = {
      thaiText: parsed.translation,
      speakerGender: params.speakerGender,
      relationshipPreset,
      register:
        params.partnerProfile?.register ??
        (params.tone === 'polite' ? ('polite' as const) : ('casual' as const)),
      politeParticle: params.partnerProfile?.politeParticle ?? ('none' as const),
    };
    const findings = auditThaiRegister(auditInput);
    const seriousFindings = findings.filter((finding) =>
      seriousAuditIssues.has(finding.issue)
    );
    if (seriousFindings.length > 0) {
      console.warn(
        `[register-audit] serious Thai register issues for preset "${relationshipPreset}": ${seriousFindings
          .map((finding) => `${finding.issue}("${finding.token}")`)
          .join(', ')}`
      );
      const repairInstruction = buildRegisterRepairInstruction(
        systemInstruction,
        seriousFindings
      );
      try {
        const repairResponse = await withAbortableTimeout(
          (abortSignal) =>
            ai.models.generateContent({
              model: primaryModel,
              contents: buildNativeTranslationUserContent({
                text: params.text,
                sourceLang: detected,
                targetLang: target,
                contextHistory: params.contextHistory,
              }),
              config: {
                ...baseTranslationConfig,
                systemInstruction: repairInstruction,
                abortSignal,
                thinkingConfig: {
                  thinkingLevel: ThinkingLevel.MINIMAL,
                },
              },
            }),
          Math.min(primaryTimeoutMs, 8000),
          'Register repair request timed out.',
          params.signal
        );
        const repaired = parseSchemaLockedTranslationResponse(
          repairResponse.text ?? ''
        );
        if (repaired.status === 'translated' && repaired.translation) {
          const verdict = evaluateLiveOutputGate({
            sourceText: params.text,
            outputText: repaired.translation,
            targetLang: target,
            sourceLang: detected,
            partnerLang: partnerLang,
            isFinal: true,
          });
          if (verdict.ok) {
            parsed = repaired;
          }
        }
      } catch (repairErr) {
        console.warn(
          '[register-audit] repair pass skipped:',
          repairErr instanceof Error ? repairErr.message : repairErr
        );
      }
    }
  }

  return {
    ...parsed,
    detectedSourceLang: detected,
    targetLang: target,
  };
}

function buildRegisterRepairInstruction(
  baseSystemInstruction: string,
  findings: readonly RegisterAuditFinding[]
): string {
  const constraints = findings
    .map((finding) => `- ${finding.issue}: "${finding.token}"`)
    .join('\n');
  return `${baseSystemInstruction}\nREGISTER REPAIR REQUIRED — fix these Thai social-register audit findings in the translation while preserving the exact meaning and entities:\n${constraints}\nReturn the corrected schema-locked JSON translation.`;
}

/**
 * Optional register-polishing pass used by the `soniox_gemini_polish` engine.
 * Streams Soniox direct captions separately; this schema-locked call resolves
 * Thai zero-anaphora / polite particles and is discarded (caller speaks the
 * direct Soniox translation) if the deterministic guardrail rejects it.
 */
export async function polishRegisterTranslation(params: {
  sourceText: string;
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  tone: ToneRegister;
  speakerGender: SpeakerGender;
  partnerLanguage?: PartnerLanguage;
  partnerProfile?: Partial<PartnerProfile>;
  verifiedContext?: ContextMessage[];
  /** Optional explicit model overrides (eval harness); defaults preserve env-based behavior. */
  primaryModel?: string;
  fallbackModel?: string;
  /** Latency budget for real-time Live polish (defaults to the REST timeout when omitted). */
  maxLatencyMs?: number;
  /** Single-attempt mode: skip fallback/zero-history retries on timeout or transient errors. */
  singleAttempt?: boolean;
  signal?: AbortSignal;
  aiClient?: Parameters<typeof generateNativeTranslation>[0]['aiClient'];
}): Promise<{
  translation: string;
  model: string;
  usedGuardrailFallback: false;
}> {
  const result = await generateNativeTranslation({
    text: params.sourceText,
    sourceLang: params.sourceLang,
    targetLang: params.targetLang,
    partnerLanguage:
      params.partnerLanguage ??
      (params.sourceLang === 'et' || params.targetLang === 'et' ? 'et' : 'en'),
    tone: params.tone,
    speakerGender: params.speakerGender,
    contextHistory: (params.verifiedContext ?? []).slice(-3),
    partnerProfile: params.partnerProfile,
    proMode: false,
    primaryModel: params.primaryModel,
    fallbackModel: params.fallbackModel,
    ...(typeof params.maxLatencyMs === 'number'
      ? { primaryTimeoutMs: params.maxLatencyMs }
      : {}),
    disableRetry: Boolean(params.singleAttempt),
    polishOnly: true,
    signal: params.signal,
    aiClient: params.aiClient,
  });
  if (
    result.status === 'translated' &&
    result.translation.trim().length > 0
  ) {
    return {
      translation: result.translation.trim(),
      model: params.primaryModel?.trim() || 'gemini-3.5-flash-lite',
      usedGuardrailFallback: false,
    };
  }
  throw new TranslationGuardrailError('empty_output', 'noop polish response');
}

function resolveGeminiThinkingLevel(
  level: ThinkingLevel | LiveThinkingLevel | undefined,
  defaultLevel: ThinkingLevel
): ThinkingLevel {
  if (!level) return defaultLevel;
  switch (level) {
    case 'minimal':
    case ThinkingLevel.MINIMAL:
      return ThinkingLevel.MINIMAL;
    case 'low':
    case ThinkingLevel.LOW:
      return ThinkingLevel.LOW;
    case 'medium':
    case ThinkingLevel.MEDIUM:
      return ThinkingLevel.MEDIUM;
    case 'high':
    case ThinkingLevel.HIGH:
      return ThinkingLevel.HIGH;
    case ThinkingLevel.XHIGH:
      return ThinkingLevel.XHIGH;
    case ThinkingLevel.THINKING_LEVEL_UNSPECIFIED:
      return ThinkingLevel.THINKING_LEVEL_UNSPECIFIED;
  }
}

interface GeminiStreamChunkLike {
  text?: string;
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
        thought?: boolean;
      }>;
    };
  }>;
}

function extractNonThoughtChunkText(chunk: GeminiStreamChunkLike | undefined): string {
  const parts = chunk?.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts) && parts.length > 0) {
    let out = '';
    for (const part of parts) {
      if (part?.thought === true) continue;
      if (typeof part?.text === 'string') {
        out += part.text;
      }
    }
    return out;
  }
  return typeof chunk?.text === 'string' ? chunk.text : '';
}

function wrapGeminiTextStream(
  rawStream: AsyncIterable<GeminiStreamChunkLike>
): AsyncIterable<string> {
  return {
    [Symbol.asyncIterator]() {
      const rawIter = rawStream[Symbol.asyncIterator]();
      return {
        async next(): Promise<IteratorResult<string>> {
          const step = await rawIter.next();
          if (step.done) {
            return { done: true, value: undefined };
          }
          return {
            done: false,
            value: extractNonThoughtChunkText(step.value),
          };
        },
        return(value?: unknown) {
          return rawIter.return
            ? rawIter.return(value).then(() => ({
                done: true as const,
                value: undefined,
              }))
            : Promise.resolve({ done: true as const, value: undefined });
        },
      };
    },
  };
}

export interface StreamLiveTextTranslationParams {
  systemInstruction: string;
  turnPrompt: string;
  recentContext?: ContextMessage[];
  primaryProvider?: LiveLlmProvider;
  fallbackProvider?: LiveLlmProvider | null;
  primaryModel?: string;
  fallbackModel?: string | null;
  primaryThinkingLevel?: ThinkingLevel | LiveThinkingLevel;
  fallbackThinkingLevel?: ThinkingLevel | LiveThinkingLevel;
  anthropicThinkingMode?: AnthropicThinkingMode;
  openrouterServiceTier?: OpenRouterServiceTier;
  temperature?: number;
  shedLoad?: boolean;
  maxOutputTokens?: number;
  maxContextTurns?: number;
  maxContextCharsPerSide?: number;
  openTimeoutMs?: number;
  firstChunkTimeoutMs?: number;
  fallbackOpenTimeoutMs?: number;
  fallbackFirstChunkTimeoutMs?: number;
  chunkStallTimeoutMs?: number;
  isAborted?: () => boolean;
  signal?: AbortSignal;
  /** Optional deterministic guardrail context; when provided, output is verified. */
  sourceText?: string;
  targetLang?: LanguageCode;
  partnerLang?: PartnerLanguage;
  knownTerms?: string[];
  turnId?: number;
  onGuardrailEvent?: (event: {
    turnId?: number;
    targetLang?: LanguageCode;
    reason: string;
    detail?: string;
    action: 'rejected';
    atMs?: number;
  }) => void;
  onTextDelta: (delta: string) => void;
  /** Optional Gemini client override for deterministic unit testing. */
  aiClient?: {
    models: Pick<ReturnType<typeof getGeminiClient>['models'], 'generateContentStream'>;
  };
  /** Optional Anthropic stream opener override for deterministic unit testing. */
  anthropicStreamOpener?: typeof openAnthropicTextStream;
  /** Optional OpenRouter stream opener override for deterministic unit testing. */
  openrouterStreamOpener?: typeof openOpenRouterTextStream;
}

export interface StreamLiveTextTranslationResult {
  producedOutput: boolean;
  fullText: string;
  model: string;
  usedFallback: boolean;
  ttftMs: number | null;
  durationMs: number;
}

/**
 * Streams a plain-text translation for live Pro / Text-Only / Walkie-Talkie turns
 * (and as a resilient fallback if `gemini-4-live` or Fast Live stalls),
 * avoiding the cost and latency of generating throwaway 24 kHz audio.
 *
 * Preserves a cache-stable `systemInstruction` (never appending dynamic per-turn
 * `recentContext` into `systemInstruction`), supports `shedLoad` model/thinking
 * step-downs for `median RTF <= 1` governance, and returns structured latency and
 * fallback telemetry.
 */
export async function streamLiveTextTranslation(
  params: StreamLiveTextTranslationParams
): Promise<StreamLiveTextTranslationResult> {
  const overallStartedAt = Date.now();
  let resolvedGeminiClient = params.aiClient;
  const ensureGeminiClient = () => {
    if (!resolvedGeminiClient) {
      resolvedGeminiClient = getGeminiClient();
    }
    return resolvedGeminiClient;
  };
  const anthropicOpener =
    params.anthropicStreamOpener ?? openAnthropicTextStream;
  const openrouterOpener =
    params.openrouterStreamOpener ?? openOpenRouterTextStream;

  let primaryProvider: LiveLlmProvider = params.primaryProvider ?? 'gemini';
  let primaryModel = params.primaryModel ?? 'gemini-4-helium';
  let primaryThinkingLevel = resolveGeminiThinkingLevel(
    params.primaryThinkingLevel,
    ThinkingLevel.LOW
  );
  let effectiveAnthropicThinkingMode = params.anthropicThinkingMode;

  let fallbackProvider: LiveLlmProvider | null =
    params.fallbackProvider === undefined ? 'gemini' : params.fallbackProvider;
  let fallbackModel =
    fallbackProvider === null
      ? null
      : params.fallbackModel === undefined
      ? 'gemini-3.5-flash-lite'
      : params.fallbackModel;
  let fallbackThinkingLevel = resolveGeminiThinkingLevel(
    params.fallbackThinkingLevel,
    ThinkingLevel.MINIMAL
  );

  if (params.shedLoad) {
    if (isLiveLlmModelId(primaryModel)) {
      const shed = resolveLoadShedLiveConfig(getLiveModelSpec(primaryModel));
      if (
        shed.provider === 'gemini' ||
        shed.provider === 'anthropic' ||
        shed.provider === 'openrouter'
      ) {
        primaryProvider = shed.provider;
      }
      primaryModel = shed.modelId;
      if (shed.thinkingLevel) {
        primaryThinkingLevel = resolveGeminiThinkingLevel(
          shed.thinkingLevel,
          ThinkingLevel.MINIMAL
        );
      }
      if (shed.anthropicThinkingMode) {
        effectiveAnthropicThinkingMode = shed.anthropicThinkingMode;
      }
      // If shedding stepped Neon -> Helium and fallback was also Helium,
      // step fallback down to Helium's own fast fallback so retries still degrade gracefully.
      if (
        shed.isShed &&
        fallbackProvider === primaryProvider &&
        fallbackModel === primaryModel &&
        isLiveLlmModelId(primaryModel)
      ) {
        const steppedSpec = getLiveModelSpec(primaryModel);
        fallbackProvider =
          steppedSpec.fallbackProvider === 'gemini' ||
          steppedSpec.fallbackProvider === 'anthropic' ||
          steppedSpec.fallbackProvider === 'openrouter'
            ? steppedSpec.fallbackProvider
            : null;
        fallbackModel = steppedSpec.fallbackModelId;
        if (steppedSpec.fallbackThinkingLevel) {
          fallbackThinkingLevel = resolveGeminiThinkingLevel(
            steppedSpec.fallbackThinkingLevel,
            ThinkingLevel.MINIMAL
          );
        }
      }
    } else if (primaryProvider === 'gemini') {
      primaryThinkingLevel = ThinkingLevel.MINIMAL;
    }
  }

  const hasFallback = Boolean(fallbackModel && fallbackProvider !== null);

  const maxContextTurns =
    typeof params.maxContextTurns === 'number' &&
    Number.isFinite(params.maxContextTurns)
      ? Math.max(0, Math.floor(params.maxContextTurns))
      : 3;
  const maxContextCharsPerSide =
    typeof params.maxContextCharsPerSide === 'number' &&
    Number.isFinite(params.maxContextCharsPerSide)
      ? Math.max(20, Math.floor(params.maxContextCharsPerSide))
      : 160;
  const openTimeoutMs = params.openTimeoutMs ?? 8500;
  const firstChunkTimeoutMs = params.firstChunkTimeoutMs ?? 9000;
  const fallbackOpenTimeoutMs = params.fallbackOpenTimeoutMs ?? openTimeoutMs;
  const fallbackFirstChunkTimeoutMs =
    params.fallbackFirstChunkTimeoutMs ?? firstChunkTimeoutMs;
  const chunkStallTimeoutMs = params.chunkStallTimeoutMs ?? 7500;

  // Keep `systemInstruction` strictly cache-stable across turns: never inject dynamic
  // `recentContext` into `systemInstruction`. Prefer `buildSonioxToGeminiLiveTurnPrompt`
  // (which embeds `<context>...</context>` inside `turnPrompt`), and only render legacy
  // `params.recentContext` into the user prompt when `turnPrompt` does not already include it.
  const cacheStableSystemInstruction = params.systemInstruction;
  const recent =
    Array.isArray(params.recentContext) &&
    maxContextTurns > 0 &&
    !params.turnPrompt.includes('<readonly_context>') &&
    !params.turnPrompt.includes('<context>')
      ? params.recentContext.slice(-maxContextTurns)
      : [];
  const speakerLabel = (lang: LanguageCode) =>
    lang === 'th' ? 'Thai' : lang === 'et' ? 'Estonian' : 'English';
  const effectiveTurnPrompt =
    recent.length > 0
      ? `<readonly_context>\n${recent
          .map(
            (m) =>
              `- [${speakerLabel(m.speaker)}] "${m.originalText.slice(0, maxContextCharsPerSide)}" -> "${m.translatedText.slice(0, maxContextCharsPerSide)}"`
          )
          .join('\n')}\n</readonly_context>\n${params.turnPrompt}`
      : params.turnPrompt;

  const geminiTemperature =
    typeof params.temperature === 'number' && Number.isFinite(params.temperature)
      ? Math.max(0, Math.min(2, params.temperature))
      : undefined;

  let deliveredAnyOutput = false;
  const runStreamModel = async (attempt: {
    provider: LiveLlmProvider;
    model: string;
    thinkingLevel: ThinkingLevel;
    attemptOpenTimeoutMs: number;
    attemptFirstChunkTimeoutMs: number;
  }): Promise<{ text: string; ttftMs: number | null }> => {
    const attemptStartedAt = Date.now();
    const streamController = new AbortController();
    const isCancelled = () =>
      Boolean(params.signal?.aborted || params.isAborted?.());
    const onExternalAbort = () => {
      streamController.abort(
        params.signal?.reason ?? new Error('Live text translation aborted.')
      );
    };
    if (params.signal) {
      if (params.signal.aborted) {
        onExternalAbort();
      } else {
        params.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const abortPollTimer = params.isAborted
      ? setInterval(() => {
          if (params.isAborted?.()) {
            streamController.abort(new Error('Live text translation aborted.'));
          }
        }, 150)
      : null;

    let stream: AsyncIterable<string>;
    try {
      if (isCancelled()) {
        throw new Error('Live text translation aborted.');
      }
      stream = await withAbortableTimeout(
        (openSignal) => {
          const onOpenAbort = () => streamController.abort(openSignal.reason);
          openSignal.addEventListener('abort', onOpenAbort, { once: true });
          const openPromise: Promise<AsyncIterable<string>> =
            attempt.provider === 'anthropic'
              ? anthropicOpener({
                  model: attempt.model,
                  systemInstruction: cacheStableSystemInstruction,
                  userPrompt: effectiveTurnPrompt,
                  maxTokens: params.maxOutputTokens,
                  thinkingMode: effectiveAnthropicThinkingMode,
                  signal: streamController.signal,
                })
              : attempt.provider === 'openrouter'
              ? openrouterOpener({
                  model: attempt.model,
                  systemInstruction: cacheStableSystemInstruction,
                  userPrompt: effectiveTurnPrompt,
                  maxTokens: params.maxOutputTokens,
                  serviceTier: params.openrouterServiceTier,
                  ...(geminiTemperature !== undefined
                    ? { temperature: geminiTemperature }
                    : {}),
                  signal: streamController.signal,
                })
              : ensureGeminiClient()
                  .models.generateContentStream({
                    model: attempt.model,
                    contents: effectiveTurnPrompt,
                    config: {
                      abortSignal: streamController.signal,
                      systemInstruction: cacheStableSystemInstruction,
                      thinkingConfig: {
                        thinkingLevel: attempt.thinkingLevel,
                      },
                      ...(geminiTemperature !== undefined
                        ? { temperature: geminiTemperature }
                        : {}),
                    },
                  })
                  .then(wrapGeminiTextStream);
          return openPromise.finally(() => {
            openSignal.removeEventListener('abort', onOpenAbort);
          });
        },
        attempt.attemptOpenTimeoutMs,
        `Live text translation (${attempt.model}) timed out.`,
        streamController.signal
      );
    } catch (err) {
      if (abortPollTimer !== null) clearInterval(abortPollTimer);
      params.signal?.removeEventListener('abort', onExternalAbort);
      streamController.abort(err);
      throw err;
    }

    let fullText = '';
    let firstDeltaAt: number | null = null;
    let receivedTextInAttempt = false;
    const pendingDeltas: string[] = [];
    const validateStreamedText = (isFinal: boolean) =>
      evaluateLiveOutputGate({
        outputText: fullText,
        sourceText: params.sourceText ?? '',
        ...(params.targetLang ? { targetLang: params.targetLang } : {}),
        partnerLang:
          params.partnerLang ?? (params.targetLang === 'et' ? 'et' : 'en'),
        isFinal,
        ...(params.knownTerms ? { knownTerms: params.knownTerms } : {}),
        ...(params.recentContext ? { recentContext: params.recentContext } : {}),
      });
    const rejectStreamedText = (
      verdict: { reason?: string; detail?: string }
    ): never => {
      pendingDeltas.length = 0;
      params.onGuardrailEvent?.({
        ...(typeof params.turnId === 'number' ? { turnId: params.turnId } : {}),
        ...(params.targetLang ? { targetLang: params.targetLang } : {}),
        reason: verdict.reason ?? 'meta_commentary',
        ...(verdict.detail ? { detail: verdict.detail } : {}),
        action: 'rejected',
        atMs: Date.now(),
      });
      throw new TranslationGuardrailError(
        verdict.reason ?? 'meta_commentary',
        verdict.detail
      );
    };
    const iterator = stream[Symbol.asyncIterator]();
    let abortedOrFailed = false;
    try {
      while (true) {
        if (isCancelled()) {
          abortedOrFailed = true;
          streamController.abort(new Error('Live text translation aborted.'));
          break;
        }
        const chunkTimeoutMs = receivedTextInAttempt
          ? chunkStallTimeoutMs
          : attempt.attemptFirstChunkTimeoutMs;
        const next = await withTimeout(
          iterator.next(),
          chunkTimeoutMs,
          `Live text translation stream (${attempt.model}) stalled.`
        );
        if (next.done) break;
        const delta = typeof next.value === 'string' ? next.value : '';
        if (delta) {
          if (firstDeltaAt === null) {
            firstDeltaAt = Date.now();
          }
          receivedTextInAttempt = true;
          fullText += delta;
          pendingDeltas.push(delta);
        }
      }
      // Hold all streamed deltas until the complete accumulated output passes validation.
      if (fullText.trim()) {
        const finalVerdict = validateStreamedText(true);
        if (!finalVerdict.ok) {
          rejectStreamedText(finalVerdict);
        }
      }
      for (const delta of pendingDeltas) {
        params.onTextDelta(delta);
        deliveredAnyOutput = true;
      }
      pendingDeltas.length = 0;
      return {
        text: fullText,
        ttftMs:
          firstDeltaAt !== null
            ? Math.max(0, firstDeltaAt - attemptStartedAt)
            : null,
      };
    } catch (err) {
      abortedOrFailed = true;
      streamController.abort(err);
      throw err;
    } finally {
      if (abortPollTimer !== null) clearInterval(abortPollTimer);
      params.signal?.removeEventListener('abort', onExternalAbort);
      if (abortedOrFailed) {
        void iterator.return?.(undefined).catch(() => {});
      }
    }
  };

  try {
    const primaryAttempt = await runStreamModel({
      provider: primaryProvider,
      model: primaryModel,
      thinkingLevel: primaryThinkingLevel,
      attemptOpenTimeoutMs: openTimeoutMs,
      attemptFirstChunkTimeoutMs: firstChunkTimeoutMs,
    });
    const trimmed = primaryAttempt.text.trim();
    if (!trimmed) {
      throw new Error('Empty streaming translation response.');
    }
    return {
      producedOutput: true,
      fullText: trimmed,
      model: primaryModel,
      usedFallback: false,
      ttftMs: primaryAttempt.ttftMs,
      durationMs: Math.max(0, Date.now() - overallStartedAt),
    };
  } catch (primaryErr) {
    const isEmptyPrimary =
      primaryErr instanceof Error &&
      primaryErr.message === 'Empty streaming translation response.';
    if (
      hasFallback &&
      !deliveredAnyOutput &&
      !params.signal?.aborted &&
      !params.isAborted?.() &&
      (isEmptyPrimary || shouldFallbackTranslationError(primaryErr))
    ) {
      try {
        const fallbackAttempt = await runStreamModel({
          provider: fallbackProvider!,
          model: fallbackModel!,
          thinkingLevel: fallbackThinkingLevel,
          attemptOpenTimeoutMs: fallbackOpenTimeoutMs,
          attemptFirstChunkTimeoutMs: fallbackFirstChunkTimeoutMs,
        });
        const trimmedFallback = fallbackAttempt.text.trim();
        return {
          producedOutput: trimmedFallback.length > 0,
          fullText: trimmedFallback,
          model: fallbackModel!,
          usedFallback: true,
          ttftMs: fallbackAttempt.ttftMs,
          durationMs: Math.max(0, Date.now() - overallStartedAt),
        };
      } catch (fallbackErr) {
        if (
          (primaryProvider === 'anthropic' ||
            primaryProvider === 'openrouter') &&
          fallbackProvider === 'gemini' &&
          fallbackErr instanceof Error &&
          !/gemini/i.test(fallbackErr.message)
        ) {
          throw new Error(`Gemini fallback failed: ${fallbackErr.message}`, {
            cause: fallbackErr,
          });
        }
        throw fallbackErr;
      }
    }
    throw primaryErr;
  }
}

const STREAM_TTS_MIN_EMIT_PCM_BYTES = 4_800; // 100ms @ 24kHz PCM16LE mono
const STREAM_TTS_MAX_EMIT_PCM_BYTES = 9_600; // 200ms @ 24kHz PCM16LE mono
const STREAM_TTS_MAX_WAV_HEADER_PROBE_BYTES = 4_096;
const STREAM_TTS_PCM_COALESCE_MAX_WAIT_MS = 50;
const STREAM_TTS_OPEN_TIMEOUT_MS = 8_000;
const STREAM_TTS_FIRST_CHUNK_TIMEOUT_MS = 9_000;
const STREAM_TTS_CHUNK_STALL_TIMEOUT_MS = 6_000;
const STREAM_TTS_SAME_MODEL_RETRY_DELAY_MS = 250;

export function buildNativeTtsStyle(params: {
  targetLang: LanguageCode;
  tone: ToneRegister;
  slow?: boolean;
}): string {
  const styleParts: string[] = [];
  if (params.targetLang === 'th') {
    styleParts.push('Native Bangkok Thai speaker');
  } else if (params.targetLang === 'et') {
    styleParts.push('Warm, clear native Estonian speaker');
  } else {
    styleParts.push('Warm, clear native English speaker');
  }

  if (params.tone === 'couple') {
    styleParts.push('warm, affectionate, conversational tone');
  } else if (params.tone === 'polite') {
    styleParts.push('polite, gentle, respectful tone');
  } else {
    styleParts.push('relaxed, natural everyday tone');
  }

  if (params.slow) {
    styleParts.push('spoken slightly slower and clearly for pronunciation practice');
  }

  return styleParts.join(', ');
}

type WavHeaderProbeResult =
  | { status: 'not_wav' }
  | { status: 'incomplete' }
  | { status: 'complete'; pcmOffset: number; dataLimitEnd: number | null };

const RIFF_MAGIC = 'RIFF';
const WAVE_MAGIC = 'WAVE';

function probeLeadingWavHeader(buf: Buffer): WavHeaderProbeResult {
  const riffCheckLen = Math.min(buf.length, 4);
  for (let i = 0; i < riffCheckLen; i++) {
    if (buf[i] !== RIFF_MAGIC.charCodeAt(i)) {
      return { status: 'not_wav' };
    }
  }
  if (buf.length < 8) {
    return { status: 'incomplete' };
  }

  const waveCheckLen = Math.min(buf.length - 8, 4);
  for (let i = 0; i < waveCheckLen; i++) {
    if (buf[8 + i] !== WAVE_MAGIC.charCodeAt(i)) {
      return { status: 'not_wav' };
    }
  }
  if (buf.length < 12) {
    return { status: 'incomplete' };
  }

  let offset = 12;
  while (true) {
    if (offset + 8 > buf.length) {
      return { status: 'incomplete' };
    }
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;

    if (chunkId === 'data') {
      const dataLimitEnd =
        chunkSize === 0 || chunkSize === 0xffffffff
          ? null
          : dataStart + chunkSize;
      return {
        status: 'complete',
        pcmOffset: dataStart,
        dataLimitEnd,
      };
    }

    const paddedSize = chunkSize + (chunkSize % 2);
    const nextOffset = dataStart + paddedSize;
    if (
      nextOffset <= offset ||
      nextOffset > STREAM_TTS_MAX_WAV_HEADER_PROBE_BYTES
    ) {
      return { status: 'incomplete' };
    }
    if (nextOffset > buf.length) {
      return { status: 'incomplete' };
    }
    offset = nextOffset;
  }
}

function waitAbortableMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, Math.max(0, ms));
    signal?.addEventListener('abort', finish, { once: true });
  });
}

function resolveGeminiTtsVoiceName(
  voiceGender?: SpeakerGender,
  voiceNameOverride?: string
): string {
  const trimmed =
    typeof voiceNameOverride === 'string' ? voiceNameOverride.trim() : '';
  return trimmed || resolveVoiceNameForGender(voiceGender);
}

export interface StreamNativeSpeechParams {
  text: string;
  targetLang: LanguageCode;
  tone: ToneRegister;
  voiceGender?: SpeakerGender;
  voiceNameOverride?: string;
  slow?: boolean;
  openTimeoutMs?: number;
  firstChunkTimeoutMs?: number;
  chunkStallTimeoutMs?: number;
  pcmCoalesceMaxWaitMs?: number;
  skipRetry?: boolean;
  isAborted?: () => boolean;
  signal?: AbortSignal;
  onAudioChunk: (base64Pcm24k: string) => void;
  /** Optional Gemini v1beta client override for deterministic unit testing. */
  aiClient?: {
    models: Pick<
      ReturnType<typeof getGeminiBetaClient>['models'],
      'generateContentStream'
    >;
  };
}

export interface StreamNativeSpeechResult {
  emittedAudio: boolean;
  totalBytes: number;
  chunkCount: number;
  model: string;
}

/**
 * Streams 24 kHz 16-bit mono PCM audio from Gemini 3.8 Flash TTS (`v1beta`
 * `generateContentStream`), normalizing optional leading RIFF/WAVE headers,
 * preserving strict 2-byte PCM16LE alignment across chunks, coalescing tiny
 * bursts (>= 4,800 B / 100ms, max 50ms wait), and slicing oversized bursts
 * into <= 9,600 B (200ms) frames.
 */
export async function streamNativeSpeech(
  params: StreamNativeSpeechParams
): Promise<StreamNativeSpeechResult> {
  if (!params.text || !params.text.trim()) {
    throw new Error('Speech synthesis did not return audio data.');
  }

  let resolvedBetaClient = params.aiClient;
  const ensureBetaClient = () => {
    if (!resolvedBetaClient) {
      resolvedBetaClient = getGeminiBetaClient();
    }
    return resolvedBetaClient;
  };

  const voiceName = resolveGeminiTtsVoiceName(
    params.voiceGender,
    params.voiceNameOverride
  );
  const style = buildNativeTtsStyle({
    targetLang: params.targetLang,
    tone: params.tone,
    slow: params.slow,
  });

  const primaryModel = resolveNativeTtsModel(params.targetLang);
  // gemini-3.8-flash-lite-tts does not support Thai; never route Thai fallback to it.
  const fallbackModel =
    params.targetLang === 'th'
      ? 'gemini-3.8-flash-tts'
      : primaryModel === 'gemini-3.8-flash-lite-tts'
      ? 'gemini-3.8-flash-tts'
      : 'gemini-3.8-flash-lite-tts';
  const isSameModelRetry = fallbackModel === primaryModel;

  const openTimeoutMs = params.openTimeoutMs ?? STREAM_TTS_OPEN_TIMEOUT_MS;
  const firstChunkTimeoutMs =
    params.firstChunkTimeoutMs ?? STREAM_TTS_FIRST_CHUNK_TIMEOUT_MS;
  const chunkStallTimeoutMs =
    params.chunkStallTimeoutMs ?? STREAM_TTS_CHUNK_STALL_TIMEOUT_MS;
  const pcmCoalesceMaxWaitMs =
    typeof params.pcmCoalesceMaxWaitMs === 'number' &&
    Number.isFinite(params.pcmCoalesceMaxWaitMs) &&
    params.pcmCoalesceMaxWaitMs >= 0
      ? Math.floor(params.pcmCoalesceMaxWaitMs)
      : STREAM_TTS_PCM_COALESCE_MAX_WAIT_MS;

  const isCancelled = () =>
    Boolean(params.signal?.aborted || params.isAborted?.());

  const createAbortError = (): Error => {
    const reason = params.signal?.reason;
    if (reason instanceof Error) {
      return reason;
    }
    const err = new Error(
      typeof reason === 'string' && reason
        ? reason
        : 'Speech synthesis aborted.'
    );
    err.name = 'AbortError';
    return err;
  };

  let emittedAnyAudio = false;

  const runStreamModel = async (
    model: string
  ): Promise<StreamNativeSpeechResult> => {
    if (isCancelled()) {
      throw createAbortError();
    }

    const streamController = new AbortController();
    const isStopped = () => isCancelled() || streamController.signal.aborted;
    let headerResolved = false;
    let headerProbe: Buffer = Buffer.alloc(0);
    let headerProbeMimeType: string | undefined;
    let receivedAudioDataInAttempt = false;
    let pcmRemainder: Buffer = Buffer.alloc(0);
    const pcmBuffers: Buffer[] = [];
    let pcmBufferedBytes = 0;
    let pcmFlushTimer: ReturnType<typeof setTimeout> | null = null;
    let attemptEmittedBytes = 0;
    let attemptChunkCount = 0;

    const clearFlushTimer = () => {
      if (pcmFlushTimer !== null) {
        clearTimeout(pcmFlushTimer);
        pcmFlushTimer = null;
      }
    };

    const clearPcmBuffers = () => {
      clearFlushTimer();
      headerProbe = Buffer.alloc(0);
      headerProbeMimeType = undefined;
      pcmBuffers.length = 0;
      pcmBufferedBytes = 0;
      pcmRemainder = Buffer.alloc(0);
    };

    const armFlushTimer = () => {
      if (pcmFlushTimer !== null || pcmBufferedBytes === 0 || isStopped()) {
        return;
      }
      pcmFlushTimer = setTimeout(() => {
        pcmFlushTimer = null;
        flushPcmBuffers(true);
      }, pcmCoalesceMaxWaitMs);
    };

    const flushPcmBuffers = (force: boolean) => {
      clearFlushTimer();
      if (isStopped()) {
        clearPcmBuffers();
        return;
      }
      if (pcmBufferedBytes === 0) return;
      if (!force && pcmBufferedBytes < STREAM_TTS_MIN_EMIT_PCM_BYTES) {
        return;
      }

      const merged =
        pcmBuffers.length === 1
          ? pcmBuffers[0]!
          : Buffer.concat(pcmBuffers, pcmBufferedBytes);
      pcmBuffers.length = 0;
      pcmBufferedBytes = 0;

      let offset = 0;
      while (offset < merged.length) {
        if (isStopped()) return;
        const remaining = merged.length - offset;
        if (!force && remaining < STREAM_TTS_MIN_EMIT_PCM_BYTES) {
          const tail = merged.subarray(offset);
          pcmBuffers.push(tail);
          pcmBufferedBytes = tail.length;
          armFlushTimer();
          break;
        }
        const frameLen = Math.min(remaining, STREAM_TTS_MAX_EMIT_PCM_BYTES);
        const slice =
          offset === 0 && frameLen === merged.length
            ? merged
            : merged.subarray(offset, offset + frameLen);
        offset += frameLen;
        if (slice.length >= 2) {
          emittedAnyAudio = true;
          attemptEmittedBytes += slice.length;
          attemptChunkCount += 1;
          params.onAudioChunk(slice.toString('base64'));
        }
      }
    };

    const pushAlignedPcmBytes = (payload: Buffer) => {
      if (payload.length === 0 || isStopped()) return;

      receivedAudioDataInAttempt = true;

      const combined =
        pcmRemainder.length > 0
          ? Buffer.concat([pcmRemainder, payload])
          : payload;
      const evenLen = combined.length & ~1;
      pcmRemainder =
        evenLen < combined.length
          ? combined.subarray(evenLen)
          : Buffer.alloc(0);

      if (evenLen <= 0) return;
      const aligned =
        evenLen === combined.length ? combined : combined.subarray(0, evenLen);
      pcmBuffers.push(aligned);
      pcmBufferedBytes += aligned.length;

      if (pcmBufferedBytes >= STREAM_TTS_MIN_EMIT_PCM_BYTES) {
        flushPcmBuffers(false);
      } else {
        armFlushTimer();
      }
    };

    const pushPcmBytes = (rawBytes: Buffer, mimeType?: string) => {
      if (rawBytes.length === 0 || isStopped()) return;

      if (headerResolved) {
        pushAlignedPcmBytes(rawBytes);
        return;
      }

      if (mimeType && !headerProbeMimeType) {
        headerProbeMimeType = mimeType;
      }
      const combined =
        headerProbe.length > 0
          ? Buffer.concat([headerProbe, rawBytes])
          : rawBytes;
      const probe = probeLeadingWavHeader(combined);

      if (probe.status === 'not_wav') {
        headerResolved = true;
        headerProbe = Buffer.alloc(0);
        headerProbeMimeType = undefined;
        pushAlignedPcmBytes(combined);
        return;
      }

      if (probe.status === 'complete') {
        headerResolved = true;
        headerProbe = Buffer.alloc(0);
        headerProbeMimeType = undefined;
        const pcmEnd =
          probe.dataLimitEnd !== null
            ? Math.min(combined.length, probe.dataLimitEnd)
            : combined.length;
        if (pcmEnd > probe.pcmOffset) {
          pushAlignedPcmBytes(combined.subarray(probe.pcmOffset, pcmEnd));
        }
        return;
      }

      // Incomplete potential WAV header: keep probing up to bounded cap.
      if (combined.length > STREAM_TTS_MAX_WAV_HEADER_PROBE_BYTES) {
        headerResolved = true;
        headerProbe = Buffer.alloc(0);
        headerProbeMimeType = undefined;
        return;
      }
      headerProbe = combined;
    };

    const onExternalAbort = () => {
      clearPcmBuffers();
      streamController.abort(createAbortError());
    };
    if (params.signal) {
      if (params.signal.aborted) {
        onExternalAbort();
      } else {
        params.signal.addEventListener('abort', onExternalAbort, {
          once: true,
        });
      }
    }
    const abortPollTimer = params.isAborted
      ? setInterval(() => {
          if (params.isAborted?.()) {
            clearPcmBuffers();
            streamController.abort(createAbortError());
          }
        }, 100)
      : null;
    abortPollTimer?.unref?.();

    let stream: AsyncIterable<{
      candidates?: Array<{
        content?: {
          parts?: Array<{
            inlineData?: { data?: string; mimeType?: string };
          }>;
        };
      }>;
    }>;

    try {
      if (isCancelled()) {
        throw createAbortError();
      }
      stream = await withAbortableTimeout(
        (openSignal) => {
          const onOpenAbort = () => streamController.abort(openSignal.reason);
          openSignal.addEventListener('abort', onOpenAbort, { once: true });
          return ensureBetaClient()
            .models.generateContentStream({
              model,
              contents: [
                {
                  role: 'user',
                  parts: [
                    {
                      text: params.text,
                      speechMetadata: {
                        style,
                      },
                    },
                  ],
                },
              ],
              config: {
                abortSignal: streamController.signal,
                responseModalities: ['AUDIO'],
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: { voiceName },
                  },
                },
              },
            })
            .finally(() => {
              openSignal.removeEventListener('abort', onOpenAbort);
            });
        },
        openTimeoutMs,
        `Streaming speech synthesis (${model}) timed out.`,
        streamController.signal
      );
    } catch (err) {
      clearPcmBuffers();
      if (abortPollTimer !== null) {
        clearInterval(abortPollTimer);
      }
      params.signal?.removeEventListener('abort', onExternalAbort);
      streamController.abort(err);
      throw err;
    }

    let iterator: AsyncIterator<{
      candidates?: Array<{
        content?: {
          parts?: Array<{
            inlineData?: { data?: string; mimeType?: string };
          }>;
        };
      }>;
    }> | null = null;
    let abortedOrFailed = false;
    try {
      iterator = stream[Symbol.asyncIterator]();
      while (true) {
        if (isCancelled()) {
          abortedOrFailed = true;
          streamController.abort(createAbortError());
          throw createAbortError();
        }
        const chunkTimeoutMs = receivedAudioDataInAttempt
          ? chunkStallTimeoutMs
          : firstChunkTimeoutMs;
        const nextPromise = iterator.next();
        nextPromise.catch(() => {});
        const next = await withAbortableTimeout(
          () => nextPromise,
          chunkTimeoutMs,
          `Streaming speech synthesis (${model}) stalled.`,
          streamController.signal
        );
        if (isCancelled()) {
          abortedOrFailed = true;
          streamController.abort(createAbortError());
          throw createAbortError();
        }
        if (next.done) break;

        const parts = next.value?.candidates?.[0]?.content?.parts ?? [];
        for (const part of parts) {
          if (isCancelled()) {
            abortedOrFailed = true;
            streamController.abort(createAbortError());
            throw createAbortError();
          }
          const data = part?.inlineData?.data;
          if (typeof data !== 'string' || data.length === 0) continue;
          const rawBuf = Buffer.from(data, 'base64');
          if (rawBuf.length === 0) continue;
          pushPcmBytes(rawBuf, part.inlineData?.mimeType);
        }
      }

      if (isCancelled()) {
        abortedOrFailed = true;
        throw createAbortError();
      }
      if (!headerResolved && headerProbe.length > 0) {
        const trailingProbe = headerProbe;
        const probeIsWavHint = Boolean(
          headerProbeMimeType && /wav/i.test(headerProbeMimeType)
        );
        headerResolved = true;
        headerProbe = Buffer.alloc(0);
        headerProbeMimeType = undefined;
        // Flush tiny raw-PCM clips (<4B) that happened to start with 'R'/'RI'/'RIF',
        // while dropping incomplete RIFF headers (>=4B or wav-typed).
        if (trailingProbe.length < 4 && !probeIsWavHint) {
          pushAlignedPcmBytes(trailingProbe);
        }
      }
      flushPcmBuffers(true);

      if (attemptEmittedBytes === 0) {
        throw new Error('Speech synthesis did not return audio data.');
      }

      return {
        emittedAudio: true,
        totalBytes: attemptEmittedBytes,
        chunkCount: attemptChunkCount,
        model,
      };
    } catch (err) {
      abortedOrFailed = true;
      clearPcmBuffers();
      streamController.abort(err);
      throw err;
    } finally {
      clearPcmBuffers();
      if (abortPollTimer !== null) {
        clearInterval(abortPollTimer);
      }
      params.signal?.removeEventListener('abort', onExternalAbort);
      if (abortedOrFailed && iterator) {
        void iterator.return?.(undefined).catch(() => {});
      }
    }
  };

  try {
    return await runStreamModel(primaryModel);
  } catch (err) {
    if (emittedAnyAudio || isCancelled()) {
      throw err;
    }
    const errMsg =
      err instanceof Error ? err.message : typeof err === 'string' ? err : '';
    const isAuthError =
      /API_KEY_INVALID|PERMISSION_DENIED|\b401\b|\b403\b|GEMINI_API_KEY is not configured/i.test(
        errMsg
      );
    if (isAuthError) {
      throw err;
    }

    const isEmptyAudioError = /did not return audio data/i.test(errMsg);
    const isModelCompatError =
      /\b400\b|\b404\b|NOT_FOUND|not found|INVALID_ARGUMENT|unsupported/i.test(
        errMsg
      );

    const canFallback = isSameModelRetry
      ? isEmptyAudioError ||
        (!params.skipRetry &&
          !isModelCompatError &&
          shouldFallbackTranslationError(err))
      : isEmptyAudioError ||
        isModelCompatError ||
        (!params.skipRetry && shouldFallbackTranslationError(err));

    if (!canFallback) {
      throw err;
    }

    if (isSameModelRetry && !isEmptyAudioError) {
      await waitAbortableMs(
        STREAM_TTS_SAME_MODEL_RETRY_DELAY_MS,
        params.signal
      );
      if (isCancelled()) {
        throw createAbortError();
      }
    }

    return await runStreamModel(fallbackModel);
  }
}

export interface SynthesizeNativeSpeechParams {
  text: string;
  targetLang: LanguageCode;
  tone: ToneRegister;
  voiceGender?: SpeakerGender;
  voiceNameOverride?: string;
  slow?: boolean;
  maxTimeoutMs?: number;
  skipRetry?: boolean;
  signal?: AbortSignal;
  /** Optional Gemini v1beta client override for deterministic unit testing. */
  aiClient?: {
    models: Pick<
      ReturnType<typeof getGeminiBetaClient>['models'],
      'generateContent'
    >;
  };
}

export async function synthesizeNativeSpeech(
  params: SynthesizeNativeSpeechParams
): Promise<string> {
  const ai = params.aiClient ?? getGeminiBetaClient();
  const voiceName = resolveGeminiTtsVoiceName(
    params.voiceGender,
    params.voiceNameOverride
  );
  const style = buildNativeTtsStyle({
    targetLang: params.targetLang,
    tone: params.tone,
    slow: params.slow,
  });

  const primaryTtsModel = resolveNativeTtsModel(params.targetLang);
  // gemini-3.8-flash-lite-tts does not support Thai; never route Thai fallback to it.
  const fallbackTtsModel =
    params.targetLang === 'th'
      ? 'gemini-3.8-flash-tts'
      : primaryTtsModel === 'gemini-3.8-flash-lite-tts'
      ? 'gemini-3.8-flash-tts'
      : 'gemini-3.8-flash-lite-tts';

  const callTts = (model: string, abortSignal: AbortSignal) =>
    ai.models.generateContent({
      model,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: params.text,
              speechMetadata: {
                style,
              },
            },
          ],
        },
      ],
      config: {
        abortSignal,
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName },
          },
        },
      },
    });

  const baseTtsTimeoutMs = resolveTtsTimeoutMs(params.text.length);
  const hasExplicitCap =
    typeof params.maxTimeoutMs === 'number' && params.maxTimeoutMs > 0;
  const totalBudgetMs = hasExplicitCap
    ? Math.min(baseTtsTimeoutMs, params.maxTimeoutMs!)
    : baseTtsTimeoutMs;
  const startedAt = Date.now();
  const isSameModelRetry = fallbackTtsModel === primaryTtsModel;
  // When sharing an explicit live timeout cap across two distinct TTS models
  // (e.g. EN/ET flash-lite-tts -> flash-tts), cap primary at ~62% so fallback
  // always retains >=38% headroom if primary stalls.
  const primaryTimeoutMs =
    hasExplicitCap && !params.skipRetry && !isSameModelRetry
      ? Math.max(4000, Math.min(totalBudgetMs, Math.round(totalBudgetMs * 0.62)))
      : totalBudgetMs;

  const runTtsModel = async (
    model: string,
    timeoutMs: number
  ): Promise<string> => {
    const response = await withAbortableTimeout(
      (abortSignal) => callTts(model, abortSignal),
      timeoutMs,
      'Speech synthesis timed out.',
      params.signal
    );
    const audioParts = (response.candidates?.[0]?.content?.parts ?? [])
      .map((part) => part.inlineData?.data)
      .filter((data): data is string => typeof data === 'string' && data.length > 0);
    const base64Audio = assembleWavFromAudioParts(audioParts, 24000);
    if (!base64Audio) {
      throw new Error('Speech synthesis did not return audio data.');
    }
    return base64Audio;
  };

  try {
    return await runTtsModel(primaryTtsModel, primaryTimeoutMs);
  } catch (err) {
    if (params.signal?.aborted) {
      throw err;
    }
    const errMsg =
      err instanceof Error ? err.message : typeof err === 'string' ? err : '';
    const isAuthError = /API_KEY_INVALID|PERMISSION_DENIED|\b401\b|\b403\b/i.test(errMsg);
    const isModelCompatOrEmpty =
      /\b400\b|\b404\b|NOT_FOUND|not found|INVALID_ARGUMENT|unsupported|did not return audio data/i.test(
        errMsg
      );
    const canFallback =
      !isAuthError &&
      ((isModelCompatOrEmpty && !isSameModelRetry) ||
        (isSameModelRetry && /did not return audio data/i.test(errMsg)) ||
        (!params.skipRetry && shouldFallbackTranslationError(err)));

    if (!canFallback) {
      throw err;
    }

    const isFastFailStatusError =
      /\b(?:429|500|502|503|504|529)\b|RESOURCE_EXHAUSTED|UNAVAILABLE|OVERLOADED|overloaded_error|rate_limit_error|high demand/i.test(
        errMsg
      );
    // When switching straight to a different fallback TTS model after a fast-fail
    // 429/5xx, skip the backoff sleep; otherwise wait abortably before retrying.
    const shouldWaitBeforeRetry =
      !isModelCompatOrEmpty &&
      !(!isSameModelRetry && isFastFailStatusError);
    if (shouldWaitBeforeRetry) {
      await waitAbortableMs(350, params.signal);
      if (params.signal?.aborted) {
        throw err;
      }
    }
    const remainingBudgetMs = hasExplicitCap
      ? totalBudgetMs - (Date.now() - startedAt)
      : baseTtsTimeoutMs;
    if (hasExplicitCap && remainingBudgetMs < 1500) {
      throw err;
    }
    return await runTtsModel(
      fallbackTtsModel,
      hasExplicitCap ? remainingBudgetMs : baseTtsTimeoutMs
    );
  }
}

export async function transcribeVoiceAudio(params: {
  audioBase64: string;
  mimeType: string;
  sourceLang: LanguageCode | 'auto';
  partnerLang: PartnerLanguage;
  enSpeakerName?: string;
  thSpeakerName?: string;
  ambientNoisy?: boolean;
  contextHistory?: ContextMessage[];
  speakerMemory?: SpeakerMemory;
  signal?: AbortSignal;
}): Promise<string> {
  const betaAi = getGeminiBetaClient();
  const standardAi = getGeminiClient();

  const isAuto = params.sourceLang === 'auto';
  const partnerName = params.partnerLang === 'et' ? 'Estonian' : 'English';
  const expectedLanguageName = isAuto
    ? `Thai or ${partnerName}`
    : params.sourceLang === 'th'
    ? 'Thai'
    : params.sourceLang === 'et'
    ? 'Estonian'
    : 'English';
  const forbiddenLangs =
    params.sourceLang === 'et' || (isAuto && params.partnerLang === 'et')
      ? 'Finnish, Hungarian, Spanish, German, French, Urdu, Arabic, Korean, Japanese, or any third language'
      : 'Spanish, German, French, Korean, Japanese, or any third language';

  const validNames = [params.enSpeakerName, params.thSpeakerName]
    .map((n) => (typeof n === 'string' ? n.trim().slice(0, 24) : ''))
    .filter(
      (n) =>
        n.length >= 2 && !/^(?:you|partner|her|him|me|mina)$/i.test(n)
    );

  const safeHistory = Array.isArray(params.contextHistory)
    ? params.contextHistory
        .filter(
          (item): item is ContextMessage =>
            Boolean(item) &&
            typeof item.originalText === 'string' &&
            typeof item.translatedText === 'string'
        )
        .slice(-3)
    : [];

  const contextHintParts: string[] = [];
  if (validNames.length > 0) {
    contextHintParts.push(`Known speaker names: ${validNames.join(', ')}.`);
  }
  if (params.speakerMemory) {
    const learnedTerms = params.speakerMemory.vocabulary.slice(0, 10);
    if (learnedTerms.length > 0) {
      contextHintParts.push(
        `Personal names/nicknames frequently used by this couple: ${learnedTerms.join(', ')}.`
      );
    }
    const langCorrections = params.speakerMemory.corrections
      .filter((c) =>
        isAuto
          ? c.lang === 'th' || c.lang === params.partnerLang
          : c.lang === params.sourceLang
      )
      .slice(0, 6);
    if (langCorrections.length > 0) {
      contextHintParts.push(
        `Common ASR mishearings to prefer the right spelling for: ${langCorrections
          .map((c) => `"${c.heard}" -> "${c.meant}"`)
          .join('; ')}.`
      );
    }
  }
  if (safeHistory.length > 0) {
    const recentSnippets = safeHistory
      .map(
        (t) =>
          `"${t.originalText.slice(0, 60)}" -> "${t.translatedText.slice(0, 60)}"`
      )
      .join(' | ');
    contextHintParts.push(
      `Recent conversation context (use ONLY to disambiguate homophones/names; NEVER copy if not spoken): ${recentSnippets}`
    );
  }
  if (params.ambientNoisy) {
    contextHintParts.push(
      'Environment note: Elevated background noise detected automatically. Focus strictly on the foreground human voice and ignore background chatter, music, clinking dishes, or wind.'
    );
  }
  const contextHintSuffix =
    contextHintParts.length > 0 ? ` ${contextHintParts.join(' ')}` : '';

  const cleanMimeType =
    typeof params.mimeType === 'string'
      ? params.mimeType.split(';')[0]
      : 'audio/wav';

  const transcribeParts = [
    {
      inlineData: {
        mimeType: cleanMimeType,
        data: params.audioBase64,
      },
    },
    {
      text: isAuto
        ? `Listen carefully and transcribe ONLY the foreground spoken ${partnerName} or Thai speech verbatim in its original script (Thai script for Thai; standard ${partnerName} orthography for ${partnerName}). Preserve short single-word replies faithfully (e.g., "Yes", "Yeah", "No", "OK", "ใช่", "ครับ", "ค่ะ", "Jah", "Ei")—never discard short valid words. The speaker is strictly speaking ${partnerName} or Thai (NEVER ${forbiddenLangs}). Output ONLY the spoken transcript with no commentary. If only silence, breathing, table taps, or background noise is heard, return an empty string.${contextHintSuffix}`
        : params.sourceLang === 'et'
        ? `Listen carefully and transcribe ONLY the foreground spoken Estonian speech verbatim in standard Estonian orthography (using ä, ö, ü, õ, š, ž where spoken). Preserve short single-word replies faithfully (e.g., "Jah", "Jaa", "Ei", "Okei")—never discard short valid words. The speaker is strictly speaking Estonian (NEVER Finnish, Hungarian, Spanish, English, Urdu, Arabic, or any other language). Output ONLY the Estonian transcript text with no commentary. If only silence, breathing, or background noise is heard, return an empty string.${contextHintSuffix}`
        : `Transcribe ONLY the foreground spoken ${expectedLanguageName} speech verbatim in its original script. Preserve short single-word replies faithfully (e.g., "Yes", "Yeah", "No", "OK", "ใช่", "ครับ", "ค่ะ")—never discard short valid words. The speaker is strictly speaking ${expectedLanguageName} (NEVER ${forbiddenLangs}). Output only the spoken transcript with no commentary. If only silence, breathing, table taps, or background noise is heard, return an empty string.${contextHintSuffix}`,
    },
  ];

  const transcribeWithFlashLite = () =>
    withAbortableTimeout(
      (abortSignal) =>
        standardAi.models.generateContent({
          model: 'gemini-3.5-flash-lite',
          contents: { parts: transcribeParts },
          config: {
            abortSignal,
            thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
          },
        }),
      9000,
      'Speech transcription timed out.',
      params.signal
    );

  const transcribeWithHelium = async () => {
    if (
      process.env.KHUU_TRANSCRIBE_FALLBACK_MODEL?.trim() ===
      'gemini-3.5-flash-lite'
    ) {
      return transcribeWithFlashLite();
    }
    try {
      return await withAbortableTimeout(
        (abortSignal) =>
          standardAi.models.generateContent({
            model: 'gemini-4-helium',
            contents: { parts: transcribeParts },
            config: {
              abortSignal,
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            },
          }),
        12000,
        'Speech transcription timed out.',
        params.signal
      );
    } catch (heliumErr) {
      if (params.signal?.aborted) {
        throw heliumErr;
      }
      return transcribeWithFlashLite();
    }
  };

  // Estonian (including auto mode with Estonian partner) is handled directly by
  // gemini-4-helium multimodal audio because gemini-3.5-transcribe misidentifies
  // short Estonian utterances as Urdu/Finnish/Hungarian.
  const shouldPreferHelium =
    params.sourceLang === 'et' || (isAuto && params.partnerLang === 'et');
  let transcribeRes;
  let usedHeliumTranscriber = shouldPreferHelium;
  if (shouldPreferHelium) {
    transcribeRes = await transcribeWithHelium();
  } else {
    try {
      transcribeRes = await withAbortableTimeout(
        (abortSignal) =>
          betaAi.models.generateContent({
            model: 'gemini-3.5-transcribe',
            contents: { parts: transcribeParts },
            config: {
              abortSignal,
            },
          }),
        10000,
        'Speech transcription timed out.',
        params.signal
      );
    } catch (transcribeErr) {
      if (params.signal?.aborted) {
        throw transcribeErr;
      }
      console.warn(
        'gemini-3.5-transcribe failed, falling back to gemini-4-helium audio transcription:',
        transcribeErr instanceof Error ? transcribeErr.message : transcribeErr
      );
      usedHeliumTranscriber = true;
      transcribeRes = await transcribeWithHelium();
    }
  }

  let transcript = cleanLiveTranscript(transcribeRes.text ?? '');

  // Self-healing retry: if gemini-3.5-transcribe returned empty audio or hallucinated
  // a foreign script/phantom word in noise, re-verify with multimodal gemini-4-helium.
  if (
    !usedHeliumTranscriber &&
    !params.signal?.aborted &&
    (!transcript || isForeignOrNoiseHallucination(transcript, params.partnerLang))
  ) {
    const retryRes = await transcribeWithHelium();
    transcript = cleanLiveTranscript(retryRes.text ?? '');
  }

  return transcript;
}

export function buildThaiPhoneticSystemInstruction(
  partnerLanguage: PartnerLanguage
): string {
  if (partnerLanguage === 'et') {
    return 'You provide an easy-to-read phonetic reading of the Thai phrase for an Estonian reader using Estonian-friendly Latin spelling: use Estonian letters (including õ, ä, ö, ü), hyphenated syllables, and mark the stressed syllable clearly with an apostrophe before it (e.g., "khop-\'khun mak"). NEVER use tone diacritics or tone-marked vowel letters (acute or caron accents do not exist in Estonian orthography); use only Estonian orthography letters. Return strictly JSON.';
  }
  return 'You provide an easy-to-read English phonetic reading with syllable dashes and tone marks (e.g., "kít-těung jang loei ná") for the Thai phrase. Return strictly JSON.';
}

export async function enrichThaiPhonetics(params: {
  thaiText: string;
  partnerLanguage: PartnerLanguage;
  signal?: AbortSignal;
  aiClient?: {
    models: {
      generateContent: (req: unknown) => Promise<{ text?: string }>;
    };
  };
}): Promise<{ phonetic: string }> {
  const ai = params.aiClient ?? getGeminiClient();
  const response = await withAbortableTimeout(
    (abortSignal) =>
      ai.models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents: `Thai: "${params.thaiText.trim().slice(0, 400)}"`,
        config: {
          abortSignal,
          systemInstruction: buildThaiPhoneticSystemInstruction(
            params.partnerLanguage
          ),
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              phonetic: { type: Type.STRING },
            },
            required: ['phonetic'],
          },
          thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
        },
      }),
    8000,
    'Phonetic enrichment timed out.',
    params.signal
  );

  const parsed = safeParseJsonObject<{
    phonetic?: string;
  }>(response.text);
  return {
    phonetic: typeof parsed.phonetic === 'string' ? parsed.phonetic.trim() : '',
  };
}

