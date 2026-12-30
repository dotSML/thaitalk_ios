import { ThinkingLevel, Type } from '@google/genai';
import {
  buildNativeTranslationPrompt,
  buildNativeTranslationUserContent,
  cleanLiveTranscript,
  detectPrimaryLanguage,
  isForeignOrNoiseHallucination,
  parseTranslationResponse,
  resolveEffectiveThaiPoliteParticle,
  resolveVoiceNameForGender,
} from './shared/utils/translationLogic.ts';
import {
  evaluateLiveOutputGate,
  shouldReleaseLiveOutputBuffer,
} from './liveOutputGate.ts';
import {
  auditThaiRegister,
  type RegisterAuditFinding,
} from './shared/utils/registerAudit.ts';
import {
  escapePromptTranscript,
  type PartnerProfile,
} from './shared/utils/translationPrompts.ts';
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
  parseLiveModel,
  resolveLoadShedLiveConfig,
} from './shared/utils/liveModels.ts';
import {
  RequestTimeoutError,
  resolveNativeTtsModel,
  resolveTtsTimeoutMs,
  safeParseJsonObject,
  shouldFallbackTranslationError,
  withAbortableTimeout,
  withTimeout,
} from './shared/utils/requestResilience.ts';
import {
  isAnthropicConfigured,
  openAnthropicTextStream,
} from './anthropicClient.ts';
import { getGeminiBetaClient, getGeminiClient } from './geminiClient.ts';
import {
  isOpenRouterConfigured,
  openOpenRouterTextStream,
} from './openrouterClient.ts';

const GEMINI_TEXT_QUOTA_BASE_COOLDOWN_MS = 60_000;
const GEMINI_TEXT_QUOTA_MAX_COOLDOWN_MS = 300_000;
const GEMINI_TEXT_OVERLOAD_BASE_COOLDOWN_MS = 20_000;
const GEMINI_TEXT_OVERLOAD_MAX_COOLDOWN_MS = 120_000;
const GEMINI_TEXT_ERROR_STREAK_CAP = 24;
const NON_GEMINI_TEXT_FALLBACK_TIMEOUT_MS = 8_500;
const PRIMARY_TRANSLATION_TIMEOUT_MS = 10_000;
const TRANSLATION_RETRY_TIMEOUT_MS = 8_500;
const TRANSLATION_FALLBACK_CLEAN_RETRY_TIMEOUT_MS = 7_500;
const REGISTER_REPAIR_TIMEOUT_MS = 8_000;
const LIVE_STREAM_OPEN_TIMEOUT_MS = 8_500;
const LIVE_STREAM_FIRST_CHUNK_TIMEOUT_MS = 9_000;
const LIVE_STREAM_CHUNK_STALL_TIMEOUT_MS = 7_500;
const TRANSCRIBE_FLASH_LITE_TIMEOUT_MS = 9_000;
const TRANSCRIBE_HELIUM_TIMEOUT_MS = 12_000;
const TRANSCRIBE_MAIN_TIMEOUT_MS = 10_000;
const PHONETIC_ENRICHMENT_TIMEOUT_MS = 8_000;
const SERIOUS_REGISTER_AUDIT_ISSUES: ReadonlySet<string> = new Set([
  'maleFemaleParticle',
  'femaleMaleParticle',
  'missingPoliteEnding',
  'mixedGenderParticles',
]);

let geminiTextCooldownUntilMs = 0;
let geminiTextConsecutiveErrorStreak = 0;

const GEMINI_QUOTA_ERROR_RE =
  /\b429\b|RESOURCE_EXHAUSTED|exceeded your current quota|quota exceeded|rate[\s_-]?limit/i;
const GEMINI_OVERLOAD_ERROR_RE =
  /\b503\b|\b529\b|UNAVAILABLE|high demand|overloaded/i;

function collectGeminiErrorSignals(
  err: unknown,
  signals: string[],
  depth = 0
): void {
  if (err === null || err === undefined || depth > 5) return;
  if (typeof err === 'string') {
    const trimmed = err.trim();
    if (!trimmed) return;
    signals.push(trimmed);
    // Parse nested JSON error payloads (e.g. Gemini REST error bodies embedded in messages).
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const jsonSlice = trimmed.slice(firstBrace, lastBrace + 1);
      try {
        const parsed: unknown = JSON.parse(jsonSlice);
        if (parsed && typeof parsed === 'object') {
          collectGeminiErrorSignals(parsed, signals, depth + 1);
        }
      } catch {
        // Not JSON; the raw string signal is already captured above.
      }
    }
    return;
  }
  if (typeof err === 'number' || typeof err === 'boolean') {
    signals.push(String(err));
    return;
  }
  if (typeof err !== 'object') return;
  const rec = err as Record<string, unknown>;
  for (const key of ['status', 'statusCode', 'code', 'defaultReason']) {
    const value = rec[key];
    if (typeof value === 'string' || typeof value === 'number') {
      signals.push(String(value));
    }
  }
  if (typeof rec.statusText === 'string' && rec.statusText.trim()) {
    signals.push(rec.statusText);
  }
  if (typeof rec.name === 'string' && rec.name.trim()) {
    signals.push(rec.name);
  }
  if (rec.message !== undefined) {
    collectGeminiErrorSignals(rec.message, signals, depth + 1);
  }
  if (rec.error !== undefined) {
    collectGeminiErrorSignals(rec.error, signals, depth + 1);
  }
  if (rec.cause !== undefined) {
    collectGeminiErrorSignals(rec.cause, signals, depth + 1);
  }
  if (rec.response && typeof rec.response === 'object') {
    const response = rec.response as Record<string, unknown>;
    if (typeof response.status === 'string' || typeof response.status === 'number') {
      signals.push(String(response.status));
    }
    if (typeof response.statusText === 'string' && response.statusText.trim()) {
      signals.push(response.statusText);
    }
    if (response.data !== undefined) {
      collectGeminiErrorSignals(response.data, signals, depth + 1);
    }
  }
}

/**
 * Classifies Gemini text-API errors that should open the process-wide circuit
 * breaker: `quota` covers HTTP 429 / RESOURCE_EXHAUSTED / rate-limit / quota
 * exhaustion; `overload` covers HTTP 503/529 / UNAVAILABLE / high demand /
 * overloaded capacity. Inspects `status`, `code`, `message`, nested causes, and
 * JSON-encoded upstream error payloads.
 */
export function isGeminiQuotaOrOverloadError(
  err: unknown
): 'quota' | 'overload' | null {
  const signals: string[] = [];
  collectGeminiErrorSignals(err, signals);
  if (signals.length === 0) return null;
  const haystack = signals.join('\n');
  if (GEMINI_QUOTA_ERROR_RE.test(haystack)) return 'quota';
  if (GEMINI_OVERLOAD_ERROR_RE.test(haystack)) return 'overload';
  return null;
}

/** True while the process-wide Gemini text circuit breaker is cooling down. */
export function isGeminiTextCoolingDown(nowMs: number = Date.now()): boolean {
  return nowMs < geminiTextCooldownUntilMs;
}

/** Resets the Gemini text circuit breaker after a verified successful Gemini call. */
export function noteGeminiTextSuccess(): void {
  geminiTextConsecutiveErrorStreak = 0;
  geminiTextCooldownUntilMs = 0;
}

/**
 * Records a Gemini text-API failure and opens/extends the process-wide cooldown
 * with exponential backoff: quota errors start at 60s and cap at 300s
 * (`60s * 2^streak`); overload errors start at 20s and cap at 120s
 * (`20s * 2^streak`). Returns the applied cooldown duration in ms, or 0 when
 * the error is not a quota/overload failure.
 */
export function noteGeminiTextError(
  err: unknown,
  nowMs: number = Date.now()
): number {
  const kind = isGeminiQuotaOrOverloadError(err);
  if (!kind) return 0;
  const streak = Math.max(
    0,
    Math.min(GEMINI_TEXT_ERROR_STREAK_CAP, geminiTextConsecutiveErrorStreak)
  );
  const baseMs =
    kind === 'quota'
      ? GEMINI_TEXT_QUOTA_BASE_COOLDOWN_MS
      : GEMINI_TEXT_OVERLOAD_BASE_COOLDOWN_MS;
  const maxMs =
    kind === 'quota'
      ? GEMINI_TEXT_QUOTA_MAX_COOLDOWN_MS
      : GEMINI_TEXT_OVERLOAD_MAX_COOLDOWN_MS;
  const cooldownMs = Math.min(maxMs, baseMs * 2 ** streak);
  geminiTextConsecutiveErrorStreak = Math.min(
    GEMINI_TEXT_ERROR_STREAK_CAP,
    geminiTextConsecutiveErrorStreak + 1
  );
  geminiTextCooldownUntilMs = Math.max(
    geminiTextCooldownUntilMs,
    nowMs + cooldownMs
  );
  return cooldownMs;
}

/** Test-only helper to reset the process-wide Gemini text circuit breaker. */
export function resetGeminiTextCooldownForTesting(): void {
  geminiTextConsecutiveErrorStreak = 0;
  geminiTextCooldownUntilMs = 0;
}

function createGeminiTextCooldownError(): Error {
  return new Error(
    'Gemini text translation is cooling down after quota/overload errors (429 RESOURCE_EXHAUSTED).'
  );
}

function readFirstNonEmptyEnv(names: string[]): string {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return '';
}

function resolveAnthropicTextFallbackModel(): string {
  return (
    readFirstNonEmptyEnv([
      'KHUU_ANTHROPIC_FALLBACK_MODEL',
      'KHUU_ANTHROPIC_MODEL',
      'ANTHROPIC_MODEL',
    ]) || getLiveModelSpec('claude-haiku-5-5').apiModelId
  );
}

function resolveOpenRouterTextFallbackModel(): string {
  return (
    readFirstNonEmptyEnv([
      'KHUU_OPENROUTER_FALLBACK_MODEL',
      'KHUU_OPENROUTER_MODEL',
      'OPENROUTER_MODEL',
    ]) || getLiveModelSpec('gpt-6-luna-fast').apiModelId
  );
}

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

function stripJsonResponseFence(rawText: string): string {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) {
    throw new Error('Empty translation response received from model.');
  }
  return cleaned;
}

function parseSchemaLockedTranslationResponse(
  rawText: string
): SchemaLockedTranslationParseResult {
  const cleaned = stripJsonResponseFence(rawText);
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

function parseNonGeminiTranslationFallbackOutput(
  rawText: string
): SchemaLockedTranslationParseResult {
  const cleaned = stripJsonResponseFence(rawText);
  // Malformed structured payloads must never leak; only plain literal text is
  // accepted as a fallback translation (and still passes the live output gate).
  if (/^[[{]/.test(cleaned)) {
    return parseSchemaLockedTranslationResponse(cleaned);
  }
  try {
    return parseSchemaLockedTranslationResponse(cleaned);
  } catch {
    const plain = cleanLiveTranscript(cleaned);
    if (!plain) {
      throw new Error('Empty translation response received from model.');
    }
    return {
      status: 'translated',
      translation: plain,
      phonetic: '',
      alternatives: [],
    };
  }
}

async function runNonGeminiTextFallbackAttempt(params: {
  provider: 'anthropic' | 'openrouter';
  systemInstruction: string;
  userPrompt: string;
  maxTokens?: number;
  temperature?: number;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ text: string; model: string }> {
  const model =
    params.provider === 'anthropic'
      ? resolveAnthropicTextFallbackModel()
      : resolveOpenRouterTextFallbackModel();
  const spec = getLiveModelSpec(
    params.provider === 'anthropic' ? 'claude-haiku-5-5' : 'gpt-6-luna-fast'
  );
  const timeoutMs =
    Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
      ? Math.floor(params.timeoutMs)
      : NON_GEMINI_TEXT_FALLBACK_TIMEOUT_MS;
  const timeoutMessage = `Fallback translation (${model}) timed out.`;
  const controller = new AbortController();
  const external = params.signal;
  const onExternalAbort = () => {
    const reason = external?.reason;
    controller.abort(
      reason instanceof Error
        ? reason
        : new Error(
            typeof reason === 'string' && reason
              ? reason
              : 'Fallback translation aborted.'
          )
    );
  };
  if (external) {
    if (external.aborted) {
      onExternalAbort();
    } else {
      external.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const deadlineMs = Date.now() + timeoutMs;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new RequestTimeoutError(timeoutMessage, timeoutMs));
  }, timeoutMs);
  let iterator: AsyncIterator<string> | null = null;
  let completed = false;
  try {
    if (controller.signal.aborted) {
      throw timedOut
        ? new RequestTimeoutError(timeoutMessage, timeoutMs)
        : controller.signal.reason instanceof Error
        ? controller.signal.reason
        : new Error('Fallback translation aborted.');
    }
    const stream =
      params.provider === 'anthropic'
        ? await openAnthropicTextStream({
            model,
            systemInstruction: params.systemInstruction,
            userPrompt: params.userPrompt,
            ...(params.maxTokens !== undefined
              ? { maxTokens: params.maxTokens }
              : {}),
            ...(spec.anthropicThinkingMode
              ? { thinkingMode: spec.anthropicThinkingMode }
              : {}),
            signal: controller.signal,
          })
        : await openOpenRouterTextStream({
            model,
            systemInstruction: params.systemInstruction,
            userPrompt: params.userPrompt,
            ...(params.maxTokens !== undefined
              ? { maxTokens: params.maxTokens }
              : {}),
            ...(spec.openrouterServiceTier
              ? { serviceTier: spec.openrouterServiceTier }
              : {}),
            ...(typeof params.temperature === 'number' &&
            Number.isFinite(params.temperature)
              ? { temperature: params.temperature }
              : {}),
            signal: controller.signal,
          });
    iterator = stream[Symbol.asyncIterator]();
    let fullText = '';
    while (true) {
      if (controller.signal.aborted) {
        if (timedOut) {
          throw new RequestTimeoutError(timeoutMessage, timeoutMs);
        }
        const reason = controller.signal.reason;
        throw reason instanceof Error
          ? reason
          : new Error('Fallback translation aborted.');
      }
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        throw new RequestTimeoutError(timeoutMessage, timeoutMs);
      }
      const next = await withTimeout(
        iterator.next(),
        remainingMs,
        timeoutMessage
      );
      if (next.done) {
        completed = true;
        break;
      }
      if (typeof next.value === 'string') {
        fullText += next.value;
      }
    }
    return { text: fullText, model };
  } catch (err) {
    if (timedOut && !(err instanceof RequestTimeoutError)) {
      throw new RequestTimeoutError(timeoutMessage, timeoutMs);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', onExternalAbort);
    if (!completed && iterator) {
      void iterator.return?.(undefined).catch(() => {});
    }
  }
}

async function generateNonGeminiFallbackTranslation(params: {
  text: string;
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  partnerLang: PartnerLanguage;
  systemInstruction: string;
  contextHistory?: ContextMessage[];
  maxOutputTokens?: number;
  temperature?: number;
  timeoutMs: number;
  signal?: AbortSignal;
  knownTerms?: string[];
}): Promise<SchemaLockedTranslationParseResult & { modelUsed: string }> {
  const providers: Array<'anthropic' | 'openrouter'> = [];
  if (isAnthropicConfigured()) providers.push('anthropic');
  if (isOpenRouterConfigured()) providers.push('openrouter');
  if (providers.length === 0) {
    throw new Error(
      'No non-Gemini text translation fallback provider is configured.'
    );
  }
  const userPrompt = buildNativeTranslationUserContent({
    text: params.text,
    sourceLang: params.sourceLang,
    targetLang: params.targetLang,
    contextHistory: params.contextHistory,
  });
  const fallbackSystemInstruction = `${params.systemInstruction}\nReturn ONLY a single JSON object (no markdown fences, no commentary) with keys: "status" ("translated" | "noop_same_language" | "noop_noise"), "source_lang" ("en" | "et" | "th" | "other"), "target_lang" ("en" | "et" | "th"), "translation" (string), "phonetic" (string), and "alternatives" (array of up to 3 strings).`;
  let lastErr: unknown = null;
  for (const provider of providers) {
    if (params.signal?.aborted) {
      const reason = params.signal.reason;
      throw reason instanceof Error
        ? reason
        : new Error('Fallback translation aborted.');
    }
    try {
      const result = await runNonGeminiTextFallbackAttempt({
        provider,
        systemInstruction: fallbackSystemInstruction,
        userPrompt,
        maxTokens: params.maxOutputTokens ?? 1024,
        ...(typeof params.temperature === 'number'
          ? { temperature: params.temperature }
          : {}),
        timeoutMs: params.timeoutMs,
        signal: params.signal,
      });
      const parsed = parseNonGeminiTranslationFallbackOutput(result.text);
      if (parsed.status === 'translated') {
        const verdict = evaluateLiveOutputGate({
          sourceText: params.text,
          outputText: parsed.translation,
          targetLang: params.targetLang,
          sourceLang: params.sourceLang,
          partnerLang: params.partnerLang,
          isFinal: true,
          ...(params.knownTerms ? { knownTerms: params.knownTerms } : {}),
        });
        if (!verdict.ok) {
          throw new TranslationGuardrailError(
            verdict.reason ?? 'meta_commentary',
            verdict.detail
          );
        }
      }
      return { ...parsed, modelUsed: result.model };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error('Non-Gemini text translation fallback failed.');
}

/**
 * Schema-locked, guardrail-verified translation pass for HTTP translate,
 * voice-turn and live register polishing. Defaults to `gemini-3.5-flash-lite`
 * with `thinkingLevel: "minimal"`; Estonian language pairs and Pro mode
 * upgrade the flash-lite default to `gemini-4-helium` with `thinkingLevel:
 * "low"` while retaining flash-lite as the timeout/rate-limit fallback.
 * Never returns freeform chat responses.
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
  knownTerms?: string[];
  signal?: AbortSignal;
  aiClient?: {
    models: {
      generateContent: (req: unknown) => Promise<{ text?: string }>;
    };
  };
}) {
  let resolvedAi:
    | NonNullable<typeof params.aiClient>
    | ReturnType<typeof getGeminiClient>
    | undefined = params.aiClient;
  const ensureAi = () => {
    if (!resolvedAi) {
      resolvedAi = getGeminiClient();
    }
    return resolvedAi;
  };
  const trackGeminiCircuit =
    params.aiClient === undefined && params.polishOnly !== true;
  const canCascadeNonGemini =
    params.polishOnly !== true &&
    params.disableRetry !== true &&
    params.aiClient === undefined;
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
  const configuredPrimaryModel =
    params.primaryModel?.trim() || envPrimaryModel || 'gemini-3.5-flash-lite';
  const isEstonianPair =
    params.sourceLang === 'et' ||
    params.targetLang === 'et' ||
    detected === 'et' ||
    target === 'et';
  const shouldUpgradeToHelium =
    (params.proMode === true || isEstonianPair) &&
    configuredPrimaryModel === 'gemini-3.5-flash-lite';
  const primaryModel = shouldUpgradeToHelium
    ? 'gemini-4-helium'
    : configuredPrimaryModel;
  const primaryThinkingLevel =
    shouldUpgradeToHelium ||
    ((params.proMode === true || isEstonianPair) &&
      primaryModel === 'gemini-4-helium')
      ? ThinkingLevel.LOW
      : ThinkingLevel.MINIMAL;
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
  let modelUsed = primaryModel;

  const runTranslation = async (
    model: string,
    contextHistory: ContextMessage[] | undefined,
    timeoutMs: number,
    timeoutMsg: string,
    thinkingLevel: ThinkingLevel = ThinkingLevel.MINIMAL
  ) => {
    const ai = ensureAi();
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
              thinkingLevel,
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
        ...(params.knownTerms ? { knownTerms: params.knownTerms } : {}),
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

  const runTrackedGeminiTranslation = async (
    model: string,
    contextHistory: ContextMessage[] | undefined,
    timeoutMs: number,
    timeoutMsg: string,
    thinkingLevel: ThinkingLevel = ThinkingLevel.MINIMAL
  ): Promise<SchemaLockedTranslationParseResult> => {
    try {
      const parsed = await runTranslation(
        model,
        contextHistory,
        timeoutMs,
        timeoutMsg,
        thinkingLevel
      );
      modelUsed = model;
      if (trackGeminiCircuit) {
        noteGeminiTextSuccess();
      }
      return parsed;
    } catch (err) {
      if (trackGeminiCircuit) {
        noteGeminiTextError(err);
      }
      throw err;
    }
  };

  const primaryTimeoutMs =
    typeof params.primaryTimeoutMs === 'number' &&
    Number.isFinite(params.primaryTimeoutMs) &&
    params.primaryTimeoutMs > 0
      ? params.primaryTimeoutMs
      : PRIMARY_TRANSLATION_TIMEOUT_MS;

  const runGeminiPipeline = async (): Promise<SchemaLockedTranslationParseResult> => {
    if (trackGeminiCircuit && isGeminiTextCoolingDown()) {
      throw createGeminiTextCooldownError();
    }
    let parsed: SchemaLockedTranslationParseResult;
    try {
      parsed = await runTrackedGeminiTranslation(
        primaryModel,
        params.contextHistory,
        primaryTimeoutMs,
        'Primary translation request timed out.',
        primaryThinkingLevel
      );
    } catch (primaryErr) {
      if (params.signal?.aborted) throw primaryErr;
      if (params.disableRetry) throw primaryErr;
      if (
        trackGeminiCircuit &&
        isGeminiTextCoolingDown() &&
        !(primaryErr instanceof TranslationGuardrailError)
      ) {
        throw primaryErr;
      }
      if (primaryErr instanceof TranslationGuardrailError) {
        // Fail-closed clean zero-history retry to avoid context poisoning.
        parsed = await runTrackedGeminiTranslation(
          primaryModel,
          undefined,
          TRANSLATION_RETRY_TIMEOUT_MS,
          'Translation timed out — please try again.',
          primaryThinkingLevel
        );
      } else if (shouldFallbackTranslationError(primaryErr)) {
        try {
          parsed = await runTrackedGeminiTranslation(
            fallbackModel,
            params.contextHistory,
            TRANSLATION_RETRY_TIMEOUT_MS,
            'Translation timed out — please try again.',
            ThinkingLevel.MINIMAL
          );
        } catch (fallbackErr) {
          if (
            trackGeminiCircuit &&
            isGeminiTextCoolingDown() &&
            !(fallbackErr instanceof TranslationGuardrailError)
          ) {
            throw fallbackErr;
          }
          if (fallbackErr instanceof TranslationGuardrailError) {
            parsed = await runTrackedGeminiTranslation(
              fallbackModel,
              undefined,
              TRANSLATION_FALLBACK_CLEAN_RETRY_TIMEOUT_MS,
              'Translation timed out — please try again.',
              ThinkingLevel.MINIMAL
            );
          } else {
            throw fallbackErr;
          }
        }
      } else {
        throw primaryErr;
      }
    }
    return parsed;
  };

  let parsed: SchemaLockedTranslationParseResult;
  let usedNonGeminiFallback = false;
  try {
    parsed = await runGeminiPipeline();
  } catch (geminiErr) {
    if (!canCascadeNonGemini || params.signal?.aborted) throw geminiErr;
    try {
      const fallbackParsed = await generateNonGeminiFallbackTranslation({
        text: params.text,
        sourceLang: detected,
        targetLang: target,
        partnerLang,
        systemInstruction,
        contextHistory: params.contextHistory,
        timeoutMs: primaryTimeoutMs,
        signal: params.signal,
        ...(params.knownTerms ? { knownTerms: params.knownTerms } : {}),
      });
      parsed = fallbackParsed;
      modelUsed = fallbackParsed.modelUsed;
      usedNonGeminiFallback = true;
    } catch (fallbackErr) {
      if (fallbackErr instanceof TranslationGuardrailError) throw fallbackErr;
      // Keep the original Gemini failure so API error mapping stays truthful.
      throw geminiErr;
    }
  }

  // Social-register auto-repair: audit Thai-target REST translations when a
  // relationship preset is set and allow at most ONE silent repair re-prompt
  // for serious register mismatches. Never runs without a preset, and never
  // burns Gemini quota during an active cooldown or after a non-Gemini cascade.
  const relationshipPreset = params.partnerProfile?.relationshipPreset;
  if (
    params.polishOnly !== true &&
    parsed.status === 'translated' &&
    target === 'th' &&
    relationshipPreset &&
    parsed.translation &&
    !usedNonGeminiFallback &&
    !(trackGeminiCircuit && isGeminiTextCoolingDown())
  ) {
    // The active speaker's gender always wins over a conflicting gendered
    // particle stored on the Thai partner profile (e.g. a female partner's
    // `kha` must never make a male English/Estonian speaker's ครับ look wrong).
    const auditPoliteParticle =
      resolveEffectiveThaiPoliteParticle({
        speakerGender: params.speakerGender,
        profile: params.partnerProfile,
      }) ?? ('none' as const);
    const auditInput = {
      thaiText: parsed.translation,
      speakerGender: params.speakerGender,
      relationshipPreset,
      register:
        params.partnerProfile?.register ??
        (params.tone === 'polite' ? ('polite' as const) : ('casual' as const)),
      politeParticle: auditPoliteParticle,
    };
    const findings = auditThaiRegister(auditInput);
    const seriousFindings = findings.filter((finding) =>
      SERIOUS_REGISTER_AUDIT_ISSUES.has(finding.issue)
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
        const ai = ensureAi();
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
                  thinkingLevel: primaryThinkingLevel,
                },
              },
            }),
          Math.min(primaryTimeoutMs, REGISTER_REPAIR_TIMEOUT_MS),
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
            ...(params.knownTerms ? { knownTerms: params.knownTerms } : {}),
          });
          if (verdict.ok) {
            parsed = repaired;
            modelUsed = primaryModel;
          }
        }
      } catch (repairErr) {
        if (trackGeminiCircuit) {
          noteGeminiTextError(repairErr);
        }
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
    modelUsed,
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
  speakerMemory?: SpeakerMemory;
  verifiedContext?: ContextMessage[];
  /** Optional explicit model overrides (eval harness); defaults preserve env-based behavior. */
  primaryModel?: string;
  fallbackModel?: string;
  /** Latency budget for real-time Live polish (defaults to the REST timeout when omitted). */
  maxLatencyMs?: number;
  /** Single-attempt mode: skip fallback/zero-history retries on timeout or transient errors. */
  singleAttempt?: boolean;
  knownTerms?: string[];
  signal?: AbortSignal;
  aiClient?: Parameters<typeof generateNativeTranslation>[0]['aiClient'];
}): Promise<{
  translation: string;
  model: string;
  usedGuardrailFallback: false;
}> {
  const trackGeminiCircuit = params.aiClient === undefined;
  if (trackGeminiCircuit && isGeminiTextCoolingDown()) {
    throw createGeminiTextCooldownError();
  }
  let result: Awaited<ReturnType<typeof generateNativeTranslation>>;
  try {
    result = await generateNativeTranslation({
      text: params.sourceText,
      sourceLang: params.sourceLang,
      targetLang: params.targetLang,
      partnerLanguage:
        params.partnerLanguage ??
        (params.sourceLang === 'et' || params.targetLang === 'et' ? 'et' : 'en'),
      tone: params.tone,
      speakerGender: params.speakerGender,
      contextHistory: (params.verifiedContext ?? []).slice(-3),
      speakerMemory: params.speakerMemory,
      partnerProfile: params.partnerProfile,
      proMode: false,
      primaryModel: params.primaryModel,
      fallbackModel: params.fallbackModel,
      ...(typeof params.maxLatencyMs === 'number'
        ? { primaryTimeoutMs: params.maxLatencyMs }
        : {}),
      disableRetry: Boolean(params.singleAttempt),
      polishOnly: true,
      ...(params.knownTerms ? { knownTerms: params.knownTerms } : {}),
      signal: params.signal,
      aiClient: params.aiClient,
    });
  } catch (err) {
    if (trackGeminiCircuit) {
      noteGeminiTextError(err);
    }
    throw err;
  }
  if (
    result.status === 'translated' &&
    result.translation.trim().length > 0
  ) {
    if (trackGeminiCircuit) {
      noteGeminiTextSuccess();
    }
    const configuredPolishPrimary =
      params.primaryModel?.trim() ||
      process.env.KHUU_TRANSLATION_MODEL?.trim() ||
      'gemini-3.5-flash-lite';
    const isEstonianPolishPair =
      params.sourceLang === 'et' || params.targetLang === 'et';
    const effectivePolishModel =
      isEstonianPolishPair &&
      configuredPolishPrimary === 'gemini-3.5-flash-lite'
        ? 'gemini-4-helium'
        : configuredPolishPrimary;
    return {
      translation: result.translation.trim(),
      model:
        typeof result.modelUsed === 'string' && result.modelUsed.trim()
          ? result.modelUsed
          : effectivePolishModel,
      usedGuardrailFallback: false,
    };
  }
  if (trackGeminiCircuit) {
    noteGeminiTextError(
      new TranslationGuardrailError('empty_output', 'noop polish response')
    );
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
  sourceLang?: LanguageCode;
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
  const trackGeminiCircuit = params.aiClient === undefined;
  const canUseAnthropicFallback = (): boolean =>
    params.anthropicStreamOpener !== undefined ||
    (params.aiClient === undefined && isAnthropicConfigured());
  const canUseOpenRouterFallback = (): boolean =>
    params.openrouterStreamOpener !== undefined ||
    (params.aiClient === undefined && isOpenRouterConfigured());
  const attemptedNonGeminiProviders = new Set<LiveLlmProvider>();
  const isGeminiCooling = (): boolean =>
    trackGeminiCircuit && isGeminiTextCoolingDown();
  const abortIsActive = (): boolean =>
    Boolean(params.signal?.aborted || params.isAborted?.());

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
    // Callers pass spec.apiModelId (e.g. "openai/gpt-6-luna" for gpt-6-luna-fast),
    // so resolve live-model aliases before checking whether load-shedding applies.
    const resolvedLiveModelId = isLiveLlmModelId(primaryModel)
      ? primaryModel
      : parseLiveModel(primaryModel);
    if (isLiveLlmModelId(resolvedLiveModelId)) {
      const shed = resolveLoadShedLiveConfig(
        getLiveModelSpec(resolvedLiveModelId)
      );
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
  const openTimeoutMs = params.openTimeoutMs ?? LIVE_STREAM_OPEN_TIMEOUT_MS;
  const firstChunkTimeoutMs =
    params.firstChunkTimeoutMs ?? LIVE_STREAM_FIRST_CHUNK_TIMEOUT_MS;
  const fallbackOpenTimeoutMs = params.fallbackOpenTimeoutMs ?? openTimeoutMs;
  const fallbackFirstChunkTimeoutMs =
    params.fallbackFirstChunkTimeoutMs ?? firstChunkTimeoutMs;
  const chunkStallTimeoutMs =
    params.chunkStallTimeoutMs ?? LIVE_STREAM_CHUNK_STALL_TIMEOUT_MS;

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
  const buildStreamTranslationResult = (
    fullText: string,
    model: string,
    usedFallback: boolean,
    ttftMs: number | null,
    producedOutput = true
  ): StreamLiveTextTranslationResult => ({
    producedOutput,
    fullText,
    model,
    usedFallback,
    ttftMs,
    durationMs: Math.max(0, Date.now() - overallStartedAt),
  });
  const runStreamModel = async (attempt: {
    provider: LiveLlmProvider;
    model: string;
    thinkingLevel: ThinkingLevel;
    attemptOpenTimeoutMs: number;
    attemptFirstChunkTimeoutMs: number;
    anthropicThinkingModeOverride?: AnthropicThinkingMode;
    openrouterServiceTierOverride?: OpenRouterServiceTier;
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
                  thinkingMode:
                    attempt.anthropicThinkingModeOverride ??
                    effectiveAnthropicThinkingMode,
                  signal: streamController.signal,
                })
              : attempt.provider === 'openrouter'
              ? openrouterOpener({
                  model: attempt.model,
                  systemInstruction: cacheStableSystemInstruction,
                  userPrompt: effectiveTurnPrompt,
                  maxTokens: params.maxOutputTokens,
                  serviceTier:
                    attempt.openrouterServiceTierOverride ??
                    params.openrouterServiceTier,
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
    let openingReleased = false;
    const pendingDeltas: string[] = [];
    const validateStreamedText = (isFinal: boolean) =>
      evaluateLiveOutputGate({
        outputText: fullText,
        sourceText: params.sourceText ?? '',
        ...(params.sourceLang ? { sourceLang: params.sourceLang } : {}),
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
          if (!openingReleased) {
            pendingDeltas.push(delta);
            if (
              shouldReleaseLiveOutputBuffer({
                outputText: fullText,
                sourceText: params.sourceText ?? '',
                targetLang: params.targetLang ?? 'th',
                isFinal: false,
                ...(params.knownTerms
                  ? { knownTerms: params.knownTerms }
                  : {}),
              })
            ) {
              const midVerdict = validateStreamedText(false);
              if (!midVerdict.ok) {
                rejectStreamedText(midVerdict);
              }
              openingReleased = true;
              for (const bufferedDelta of pendingDeltas) {
                params.onTextDelta(bufferedDelta);
                deliveredAnyOutput = true;
              }
              pendingDeltas.length = 0;
            }
          } else {
            const midVerdict = validateStreamedText(false);
            if (!midVerdict.ok) {
              rejectStreamedText(midVerdict);
            }
            params.onTextDelta(delta);
            deliveredAnyOutput = true;
          }
        }
      }
      // Always run final validation once the stream completes; flush any deltas
      // still buffered below the opening release threshold on valid short turns.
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

  const runStreamAttemptTracked = async (attempt: {
    provider: LiveLlmProvider;
    model: string;
    thinkingLevel: ThinkingLevel;
    attemptOpenTimeoutMs: number;
    attemptFirstChunkTimeoutMs: number;
    anthropicThinkingModeOverride?: AnthropicThinkingMode;
    openrouterServiceTierOverride?: OpenRouterServiceTier;
  }): Promise<{ text: string; ttftMs: number | null }> => {
    if (attempt.provider === 'gemini' && isGeminiCooling()) {
      throw createGeminiTextCooldownError();
    }
    if (attempt.provider !== 'gemini') {
      attemptedNonGeminiProviders.add(attempt.provider);
    }
    try {
      return await runStreamModel(attempt);
    } catch (err) {
      if (attempt.provider === 'gemini' && trackGeminiCircuit) {
        noteGeminiTextError(err);
      }
      throw err;
    }
  };

  const streamNonGeminiFallbackTranslation =
    async (): Promise<StreamLiveTextTranslationResult | null> => {
      const candidates: Array<'anthropic' | 'openrouter'> = [];
      if (canUseAnthropicFallback()) candidates.push('anthropic');
      if (canUseOpenRouterFallback()) candidates.push('openrouter');
      let lastFallbackGuardrailError: TranslationGuardrailError | null = null;
      for (const provider of candidates) {
        if (attemptedNonGeminiProviders.has(provider)) continue;
        if (deliveredAnyOutput || abortIsActive()) return null;
        const providerSpec =
          provider === 'anthropic'
            ? getLiveModelSpec('claude-haiku-5-5')
            : getLiveModelSpec('gpt-6-luna-fast');
        const model =
          provider === 'anthropic'
            ? resolveAnthropicTextFallbackModel()
            : resolveOpenRouterTextFallbackModel();
        try {
          const attempt = await runStreamAttemptTracked({
            provider,
            model,
            thinkingLevel: ThinkingLevel.MINIMAL,
            attemptOpenTimeoutMs: fallbackOpenTimeoutMs,
            attemptFirstChunkTimeoutMs: fallbackFirstChunkTimeoutMs,
            ...(provider === 'anthropic' && providerSpec.anthropicThinkingMode
              ? {
                  anthropicThinkingModeOverride:
                    providerSpec.anthropicThinkingMode,
                }
              : {}),
            ...(provider === 'openrouter' && providerSpec.openrouterServiceTier
              ? {
                  openrouterServiceTierOverride:
                    providerSpec.openrouterServiceTier,
                }
              : {}),
          });
          const trimmed = attempt.text.trim();
          if (!trimmed) {
            continue;
          }
          return buildStreamTranslationResult(
            trimmed,
            model,
            true,
            attempt.ttftMs
          );
        } catch (err) {
          if (abortIsActive()) throw err;
          if (err instanceof TranslationGuardrailError) {
            lastFallbackGuardrailError = err;
          }
        }
      }
      if (lastFallbackGuardrailError) {
        throw lastFallbackGuardrailError;
      }
      return null;
    };

  {
    let primaryError: unknown = null;
    let primaryEmpty = false;
    let primarySkippedForCooldown = false;
    let geminiFailedOrSkipped = false;

    if (primaryProvider === 'gemini' && isGeminiCooling()) {
      primarySkippedForCooldown = true;
      geminiFailedOrSkipped = true;
      primaryError = createGeminiTextCooldownError();
    } else {
      try {
        const primaryAttempt = await runStreamAttemptTracked({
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
        if (primaryProvider === 'gemini' && trackGeminiCircuit) {
          noteGeminiTextSuccess();
        }
        return buildStreamTranslationResult(
          trimmed,
          primaryModel,
          false,
          primaryAttempt.ttftMs
        );
      } catch (primaryErr) {
        primaryError = primaryErr;
        primaryEmpty =
          primaryErr instanceof Error &&
          primaryErr.message === 'Empty streaming translation response.';
        if (primaryProvider === 'gemini') {
          geminiFailedOrSkipped = true;
        }
      }
    }

    const geminiCooldownBlocksFallback =
      fallbackProvider === 'gemini' && isGeminiCooling();
    if (geminiCooldownBlocksFallback) {
      geminiFailedOrSkipped = true;
    }

    const canAttemptConfiguredFallback =
      hasFallback &&
      !deliveredAnyOutput &&
      !abortIsActive() &&
      !geminiCooldownBlocksFallback &&
      (primaryEmpty ||
        primarySkippedForCooldown ||
        shouldFallbackTranslationError(primaryError));

    let fallbackError: unknown = null;
    if (canAttemptConfiguredFallback) {
      try {
        const fallbackAttempt = await runStreamAttemptTracked({
          provider: fallbackProvider!,
          model: fallbackModel!,
          thinkingLevel: fallbackThinkingLevel,
          attemptOpenTimeoutMs: fallbackOpenTimeoutMs,
          attemptFirstChunkTimeoutMs: fallbackFirstChunkTimeoutMs,
        });
        const trimmedFallback = fallbackAttempt.text.trim();
        if (
          trimmedFallback &&
          fallbackProvider === 'gemini' &&
          trackGeminiCircuit
        ) {
          noteGeminiTextSuccess();
        }
        return buildStreamTranslationResult(
          trimmedFallback,
          fallbackModel!,
          true,
          fallbackAttempt.ttftMs,
          trimmedFallback.length > 0
        );
      } catch (fallbackErr) {
        fallbackError = fallbackErr;
        if (fallbackProvider === 'gemini') {
          geminiFailedOrSkipped = true;
        }
        if (
          (primaryProvider === 'anthropic' ||
            primaryProvider === 'openrouter') &&
          fallbackProvider === 'gemini' &&
          fallbackErr instanceof Error &&
          !/gemini/i.test(fallbackErr.message)
        ) {
          fallbackError = new Error(
            `Gemini fallback failed: ${fallbackErr.message}`,
            { cause: fallbackErr }
          );
        }
      }
    }

    const lastError = fallbackError ?? primaryError;

    const canCascadeToNonGemini =
      geminiFailedOrSkipped &&
      !deliveredAnyOutput &&
      !abortIsActive() &&
      !(lastError instanceof TranslationGuardrailError);

    if (canCascadeToNonGemini) {
      const cascadeResult = await streamNonGeminiFallbackTranslation();
      if (cascadeResult) {
        return cascadeResult;
      }
    }

    throw (
      lastError ??
      primaryError ??
      new Error('Empty streaming translation response.')
    );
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
  sourceLang?: LanguageCode;
}): string {
  const styleParts: string[] = [];
  const isCrossLingualAccent = Boolean(
    params.sourceLang &&
      params.sourceLang !== params.targetLang &&
      !params.slow
  );
  if (isCrossLingualAccent) {
    if (params.targetLang === 'th') {
      styleParts.push(
        'Natural, conversational Thai spoken with a gentle, warm Western accent and clear Thai tones'
      );
    } else if (params.targetLang === 'et') {
      styleParts.push(
        'Warm, clear conversational Estonian spoken with a gentle, natural Thai accent'
      );
    } else {
      styleParts.push(
        'Warm, clear conversational English spoken with a gentle, natural Thai accent'
      );
    }
  } else if (params.targetLang === 'th') {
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

function resolveNativeTtsFallbackModel(
  targetLang: LanguageCode,
  primaryModel: string
): string {
  // gemini-3.8-flash-lite-tts does not support Thai; never route Thai fallback to it.
  return targetLang === 'th'
    ? 'gemini-3.8-flash-tts'
    : primaryModel === 'gemini-3.8-flash-lite-tts'
    ? 'gemini-3.8-flash-tts'
    : 'gemini-3.8-flash-lite-tts';
}

function buildNativeSpeechContents(text: string, style: string) {
  return [
    {
      role: 'user',
      parts: [
        {
          text,
          speechMetadata: {
            style,
          },
        },
      ],
    },
  ];
}

function buildNativeSpeechConfig(voiceName: string, abortSignal: AbortSignal) {
  return {
    abortSignal,
    responseModalities: ['AUDIO'],
    speechConfig: {
      voiceConfig: {
        prebuiltVoiceConfig: { voiceName },
      },
    },
  };
}

export interface StreamNativeSpeechParams {
  text: string;
  targetLang: LanguageCode;
  tone: ToneRegister;
  sourceLang?: LanguageCode;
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
    sourceLang: params.sourceLang,
  });

  const primaryModel = resolveNativeTtsModel(params.targetLang);
  const fallbackModel = resolveNativeTtsFallbackModel(
    params.targetLang,
    primaryModel
  );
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

    const resetHeaderProbe = () => {
      headerResolved = true;
      headerProbe = Buffer.alloc(0);
      headerProbeMimeType = undefined;
    };

    const abortActiveStream = () => {
      clearPcmBuffers();
      streamController.abort(createAbortError());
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
        resetHeaderProbe();
        pushAlignedPcmBytes(combined);
        return;
      }

      if (probe.status === 'complete') {
        resetHeaderProbe();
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
        resetHeaderProbe();
        return;
      }
      headerProbe = combined;
    };

    const onExternalAbort = () => {
      abortActiveStream();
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
            abortActiveStream();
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
              contents: buildNativeSpeechContents(params.text, style),
              config: buildNativeSpeechConfig(
                voiceName,
                streamController.signal
              ),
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
        resetHeaderProbe();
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
  sourceLang?: LanguageCode;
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
    sourceLang: params.sourceLang,
  });

  const primaryTtsModel = resolveNativeTtsModel(params.targetLang);
  const fallbackTtsModel = resolveNativeTtsFallbackModel(
    params.targetLang,
    primaryTtsModel
  );

  const callTts = (model: string, abortSignal: AbortSignal) =>
    ai.models.generateContent({
      model,
      contents: buildNativeSpeechContents(params.text, style),
      config: buildNativeSpeechConfig(voiceName, abortSignal),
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
    'Finnish, Lao, Vietnamese, Burmese, Khmer, Malay, Indonesian, Filipino/Tagalog, Hungarian, Spanish, German, French, Urdu, Arabic, Korean, Japanese, Chinese, Russian, or any third language';

  const sanitizePromptHint = (raw: string, maxLen: number): string =>
    escapePromptTranscript(raw.trim())
      .replace(/["'`]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLen);

  const validNames = [params.enSpeakerName, params.thSpeakerName]
    .map((n) => (typeof n === 'string' ? sanitizePromptHint(n, 24) : ''))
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
    const learnedTerms = params.speakerMemory.vocabulary
      .map((term) => sanitizePromptHint(term, 48))
      .filter(Boolean)
      .slice(0, 10);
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
      .slice(0, 6)
      .map((c) => ({
        heard: sanitizePromptHint(c.heard, 40),
        meant: sanitizePromptHint(c.meant, 40),
      }))
      .filter((c) => c.heard && c.meant);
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
          `"${sanitizePromptHint(t.originalText, 60)}" -> "${sanitizePromptHint(t.translatedText, 60)}"`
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

  const autoPartnerShortReplies =
    params.partnerLang === 'et'
      ? '"Jah", "Jaa", "Ei", "Okei"'
      : '"Yes", "Yeah", "No", "OK"';
  const autoLoanwordAllowance =
    params.partnerLang === 'et'
      ? ' Explicitly ALLOW and preserve everyday English loanwords and brand names spoken inside Estonian or Thai speech (e.g., "location", "Wi-Fi", "check-in", "Bolt", "Starbucks", "OK", "Grab", "LINE") instead of forbidding English.'
      : '';
  const transcriptionInstruction = isAuto
    ? `Listen carefully and transcribe ONLY the foreground spoken ${partnerName} or Thai speech verbatim in its original script (Thai script for Thai; standard ${partnerName} orthography for ${partnerName}).${autoLoanwordAllowance} Preserve short single-word replies faithfully (e.g., ${autoPartnerShortReplies}, "ใช่", "ครับ", "ค่ะ")—never discard short valid words. The speaker is strictly speaking ${partnerName} or Thai (NEVER ${forbiddenLangs}). Output ONLY the spoken transcript with no commentary. If only silence, breathing, table taps, or background noise is heard, return an empty string.${contextHintSuffix}`
    : params.sourceLang === 'et'
    ? `Listen carefully and transcribe ONLY the foreground spoken Estonian speech verbatim in standard Estonian orthography (using ä, ö, ü, õ, š, ž where spoken). Preserve natural spoken/colloquial Estonian exactly as spoken ("ma", "sa", "ei tea", "pole", "noh", "vä", "kuule", "ei viitsi") rather than normalizing or translating it. Explicitly ALLOW and preserve everyday English loanwords and brand names spoken inside Estonian sentences (e.g., "location", "Wi-Fi", "check-in", "Bolt", "Starbucks") instead of forbidding English. Preserve short single-word replies faithfully (e.g., "Jah", "Jaa", "Ei", "Okei")—never discard short valid words. The speaker is strictly speaking Estonian: NEVER rewrite Estonian speech as Finnish (never minä, sinä, kyllä, tämä) or English, and never use Lao, Vietnamese, Burmese, Khmer, Malay, Indonesian, Filipino/Tagalog, Hungarian, Spanish, Urdu, Arabic, or any other third language. Output ONLY the Estonian transcript text with no commentary. If only silence, breathing, or background noise is heard, return an empty string.${contextHintSuffix}`
    : params.sourceLang === 'th'
    ? `Listen carefully and transcribe ONLY the foreground spoken Thai speech verbatim in Thai script. Preserve natural spoken Thai exactly as spoken (including polite particles and colloquial forms). Explicitly ALLOW and preserve everyday English loanwords and brand names spoken inside Thai sentences (e.g., "OK", "Grab", "LINE", "Starbucks", "Wi-Fi", "condo") instead of forbidding English. Preserve short single-word replies faithfully (e.g., "ใช่", "ครับ", "ค่ะ", "ไม่", "ได้")—never discard short valid words. The speaker is strictly speaking Thai (NEVER ${forbiddenLangs}). Output ONLY the Thai transcript text with no commentary. If only silence, breathing, table taps, or background noise is heard, return an empty string.${contextHintSuffix}`
    : `Transcribe ONLY the foreground spoken ${expectedLanguageName} speech verbatim in its original script. Preserve short single-word replies faithfully (e.g., "Yes", "Yeah", "No", "OK")—never discard short valid words. The speaker is strictly speaking ${expectedLanguageName} (NEVER ${forbiddenLangs}). Output only the spoken transcript with no commentary. If only silence, breathing, table taps, or background noise is heard, return an empty string.${contextHintSuffix}`;

  const audioPart = {
    inlineData: {
      mimeType: cleanMimeType,
      data: params.audioBase64,
    },
  };
  const buildTranscribeParts = (instruction: string) => [
    audioPart,
    { text: instruction },
  ];
  const transcribeParts = buildTranscribeParts(transcriptionInstruction);

  const transcribeWithFlashLite = (parts = transcribeParts) =>
    withAbortableTimeout(
      (abortSignal) =>
        standardAi.models.generateContent({
          model: 'gemini-3.5-flash-lite',
          contents: { parts },
          config: {
            abortSignal,
            thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
          },
        }),
      TRANSCRIBE_FLASH_LITE_TIMEOUT_MS,
      'Speech transcription timed out.',
      params.signal
    );

  const transcribeWithHelium = async (parts = transcribeParts) => {
    if (
      process.env.KHUU_TRANSCRIBE_FALLBACK_MODEL?.trim() ===
      'gemini-3.5-flash-lite'
    ) {
      return transcribeWithFlashLite(parts);
    }
    try {
      return await withAbortableTimeout(
        (abortSignal) =>
          standardAi.models.generateContent({
            model: 'gemini-4-helium',
            contents: { parts },
            config: {
              abortSignal,
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            },
          }),
        TRANSCRIBE_HELIUM_TIMEOUT_MS,
        'Speech transcription timed out.',
        params.signal
      );
    } catch (heliumErr) {
      if (params.signal?.aborted) {
        throw heliumErr;
      }
      return transcribeWithFlashLite(parts);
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
        TRANSCRIBE_MAIN_TIMEOUT_MS,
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

  // Estonian sanity check: explicitly requested Estonian audio (including
  // auto mode with an Estonian partner) occasionally drifts into Finnish.
  // Retry ONCE with a strict corrective hint before returning so Finnish-only
  // tokens never reach translation.
  const isEstonianTranscriptionMode =
    params.sourceLang === 'et' || (isAuto && params.partnerLang === 'et');
  if (
    isEstonianTranscriptionMode &&
    !params.signal?.aborted &&
    containsFinnishOnlyMarkers(transcript)
  ) {
    const correctiveInstruction = `${transcriptionInstruction} CORRECTION: The previous attempt drifted into Finnish (minä/sinä/kyllä/tämä). Re-transcribe strictly as Estonian, not Finnish, preserving any English loanwords or brand names spoken.`;
    try {
      const retryRes = await transcribeWithHelium(
        buildTranscribeParts(correctiveInstruction)
      );
      transcript = cleanLiveTranscript(retryRes.text ?? '');
    } catch (retryErr) {
      if (params.signal?.aborted) throw retryErr;
      console.warn(
        'Estonian corrective transcription retry failed:',
        retryErr instanceof Error ? retryErr.message : retryErr
      );
    }
  }

  return transcript;
}

const FINNISH_ONLY_MARKERS_RE =
  /(?<![\p{L}])(minä|sinä|kyllä|tämä|tuo|hyvä|kiitos|anteeksi|en ole)(?![\p{L}])/iu;

function containsFinnishOnlyMarkers(text: string): boolean {
  return FINNISH_ONLY_MARKERS_RE.test(text);
}

export function buildThaiPhoneticSystemInstruction(
  partnerLanguage: PartnerLanguage
): string {
  if (partnerLanguage === 'et') {
    return 'You provide an easy-to-read phonetic reading of the Thai phrase for an Estonian reader using Estonian-friendly Latin spelling: use Estonian letters (including õ, ä, ö, ü, š, ž), write syllables separated by hyphens, mark stress clearly in Estonian spelling, write long Thai vowels with doubled Estonian vowels (aa, uu, ee, oo), and double long consonants as in Estonian (e.g., "kop-kuun maak", "sawadii krap"). NEVER use English-only phonetic digraphs, apostrophes, tone diacritics, or tone-marked vowel letters (acute or caron accents do not exist in Estonian orthography). Do NOT write short-vowel "mak" for long Thai มาก (use "maak"). Use only Estonian orthography letters. Return strictly JSON.';
  }
  return 'You provide an easy-to-read English phonetic reading of the Thai phrase with syllable dashes, consistent tone marks (e.g., á/à/â/ǎ), and explicit long-vowel spelling (e.g., "kít-těung jang loei ná", "kòp-kun mâak"). Use the same tone-mark convention throughout and keep vowel length clear. Return strictly JSON.';
}

const ESTONIAN_PHONETIC_TONE_FOLD: Readonly<Record<string, string>> = {
  á: 'a', à: 'a', â: 'a', ǎ: 'a', ā: 'a', ă: 'a', ạ: 'a', ả: 'a', ã: 'a',
  ấ: 'a', ầ: 'a', ẩ: 'a', ẫ: 'a', ậ: 'a', ắ: 'a', ằ: 'a', ẳ: 'a', ẵ: 'a', ặ: 'a',
  é: 'e', è: 'e', ê: 'e', ě: 'e', ē: 'e', ĕ: 'e', ẹ: 'e', ẻ: 'e', ẽ: 'e',
  ế: 'e', ề: 'e', ể: 'e', ễ: 'e', ệ: 'e',
  í: 'i', ì: 'i', î: 'i', ǐ: 'i', ī: 'i', ĭ: 'i', ị: 'i', ỉ: 'i', ĩ: 'i',
  ó: 'o', ò: 'o', ô: 'o', ǒ: 'o', ō: 'o', ŏ: 'o', ọ: 'o', ỏ: 'o', õ: 'õ',
  ố: 'o', ồ: 'o', ổ: 'o', ỗ: 'o', ộ: 'o', ớ: 'o', ờ: 'o', ở: 'o', ỡ: 'o', ợ: 'o',
  ú: 'u', ù: 'u', û: 'u', ǔ: 'u', ū: 'u', ŭ: 'u', ụ: 'u', ủ: 'u', ũ: 'u', ư: 'u',
  ứ: 'u', ừ: 'u', ử: 'u', ữ: 'u', ự: 'u',
  ý: 'y', ỳ: 'y', ŷ: 'y', ȳ: 'y', ỵ: 'y', ỷ: 'y', ỹ: 'y',
  Á: 'A', À: 'A', Â: 'A', Ǎ: 'A', Ā: 'A', Ă: 'A', Ạ: 'A', Ả: 'A', Ã: 'A',
  É: 'E', È: 'E', Ê: 'E', Ě: 'E', Ē: 'E', Ĕ: 'E', Ẹ: 'E', Ẻ: 'E', Ẽ: 'E',
  Í: 'I', Ì: 'I', Î: 'I', Ǐ: 'I', Ī: 'I', Ĭ: 'I', Ị: 'I', Ỉ: 'I', Ĩ: 'I',
  Ó: 'O', Ò: 'O', Ô: 'O', Ǒ: 'O', Ō: 'O', Ŏ: 'O', Ọ: 'O', Ỏ: 'O', Õ: 'Õ',
  Ú: 'U', Ù: 'U', Û: 'U', Ǔ: 'U', Ū: 'U', Ŭ: 'U', Ụ: 'U', Ủ: 'U', Ũ: 'U',
  Ý: 'Y', Ỳ: 'Y', Ŷ: 'Y', Ȳ: 'Y', Ỵ: 'Y', Ỷ: 'Y', Ỹ: 'Y',
};

/**
 * Deterministically strips stray acute/caron/grave tone diacritics from an
 * Estonian phonetic reading while preserving genuine Estonian letters
 * (õ, ä, ö, ü, š, ž).
 */
export function normalizeEstonianThaiPhonetic(phonetic: string): string {
  const normalized = phonetic.normalize('NFC');
  let out = '';
  for (const ch of normalized) {
    out += ESTONIAN_PHONETIC_TONE_FOLD[ch] ?? ch;
  }
  // Preserve genuine Estonian š/ž (their caron decomposes to U+030C under NFD)
  // while stripping stray standalone acute/caron/grave tone marks.
  return out
    .replace(/š/g, '\uE000')
    .replace(/Š/g, '\uE001')
    .replace(/ž/g, '\uE002')
    .replace(/Ž/g, '\uE003')
    .normalize('NFD')
    .replace(/[\u0300\u0301\u030C]/g, '')
    .normalize('NFC')
    .replace(/\uE000/g, 'š')
    .replace(/\uE001/g, 'Š')
    .replace(/\uE002/g, 'ž')
    .replace(/\uE003/g, 'Ž');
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
    PHONETIC_ENRICHMENT_TIMEOUT_MS,
    'Phonetic enrichment timed out.',
    params.signal
  );

  const parsed = safeParseJsonObject<{
    phonetic?: string;
  }>(response.text);
  const rawPhonetic =
    typeof parsed.phonetic === 'string' ? parsed.phonetic.trim() : '';
  const phonetic =
    params.partnerLanguage === 'et'
      ? normalizeEstonianThaiPhonetic(rawPhonetic).trim()
      : rawPhonetic;
  return { phonetic };
}

