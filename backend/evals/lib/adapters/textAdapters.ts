import type {
  EvalVariantInfo,
  ResolvedEvalCase,
  TextVariantKind,
  TranslationAttemptResult,
} from '../types.ts';
import type {
  LiveModelId,
  SpeakerMemory,
} from '../../../server/shared/types/translator.ts';
import {
  LIVE_MODELS,
  getLiveModelSpec,
  isLiveModelId,
  type LiveModelSpec,
} from '../../../server/shared/utils/liveModels.ts';
import { parseGlossaryTerms } from '../../../server/shared/utils/liveProtocolLogic.ts';
import { resolveSonioxFastSpeakerGender } from '../../../server/shared/utils/sonioxFastLiveLogic.ts';
import {
  buildLiveLlmTurnPrompts,
  toGeminiThinkingLevel,
} from '../../../server/liveTranslators/liveTurnPrompts.ts';
import {
  TranslationGuardrailError,
  generateNativeTranslation,
  polishRegisterTranslation,
  streamLiveTextTranslation,
} from '../../../server/translationService.ts';
import type { OpenAnthropicTextStreamParams } from '../../../server/anthropicClient.ts';
import type { OpenRouterTextStreamParams } from '../../../server/openrouterClient.ts';

export const DEFAULT_TEXT_MODEL = 'gemini-3.5-flash-lite';

export interface TextAdapterDeps {
  aiClient?: {
    models: {
      generateContent: (req: unknown) => Promise<{ text?: string }>;
      generateContentStream: (
        req: unknown
      ) => Promise<AsyncIterable<unknown>>;
    };
  };
  anthropicStreamOpener?: (
    params: OpenAnthropicTextStreamParams
  ) => Promise<AsyncIterable<string>>;
  openrouterStreamOpener?: (
    params: OpenRouterTextStreamParams
  ) => Promise<AsyncIterable<string>>;
}

export interface TextVariantSpec {
  id: string;
  kind: TextVariantKind;
  apiModelId: string;
  liveModelId?: LiveModelId;
  info: EvalVariantInfo;
}

const LIVE_MODELS_BY_ID = new Map(LIVE_MODELS.map((spec) => [spec.id, spec]));

export function allLlmTtsLiveModelIds(): LiveModelId[] {
  return LIVE_MODELS.filter((spec) => spec.pipeline === 'llm-tts').map(
    (spec) => spec.id
  );
}

export function parseTextVariant(rawId: string): {
  variant?: TextVariantSpec;
  error?: string;
} {
  const id = rawId.trim();
  if (!id) return { error: 'empty text variant id' };
  if (id.includes(':')) {
    const colon = id.indexOf(':');
    const kindRaw = id.slice(0, colon).trim();
    const modelRaw = id.slice(colon + 1).trim();
    if (kindRaw === 'native' || kindRaw === 'polish') {
      const apiModelId = modelRaw || DEFAULT_TEXT_MODEL;
      return {
        variant: {
          id: `${kindRaw}:${apiModelId}`,
          kind: kindRaw,
          apiModelId,
          info: {
            id: `${kindRaw}:${apiModelId}`,
            tier: 'text',
            kind: kindRaw,
            label: `${kindRaw === 'polish' ? 'Register polish' : 'Native translate'} (${apiModelId})`,
            stages: kindRaw === 'polish' ? 'mt-polish' : 'mt-native',
            requiresKeys: ['gemini'],
            apiModelId,
          },
        },
      };
    }
    if (kindRaw === 'llm-tts') {
      if (!modelRaw) {
        return {
          error: `llm-tts variant requires a model id (${allLlmTtsLiveModelIds().join(', ')})`,
        };
      }
      if (!isLiveModelId(modelRaw)) {
        return {
          error: `unknown live model id "${modelRaw}" for llm-tts variant (available: ${allLlmTtsLiveModelIds().join(', ')})`,
        };
      }
      const spec = getLiveModelSpec(modelRaw);
      if (spec.pipeline !== 'llm-tts') {
        return {
          error: `live model "${modelRaw}" uses pipeline "${spec.pipeline}" (audio-only on the server); evaluate it with --tier live instead`,
        };
      }
      return {
        variant: {
          id: `llm-tts:${spec.id}`,
          kind: 'llm-tts',
          apiModelId: spec.apiModelId,
          liveModelId: spec.id,
          info: {
            id: `llm-tts:${spec.id}`,
            tier: 'text',
            kind: 'llm-tts',
            label: `LLM stream ${spec.fullLabel}`,
            stages: 'mt-live-llm',
            requiresKeys:
              spec.provider === 'anthropic'
                ? ['anthropic']
                : spec.provider === 'openrouter'
                ? ['openrouter']
                : ['gemini'],
            apiModelId: spec.apiModelId,
            liveModelId: spec.id,
          },
        },
      };
    }
    return {
      error: `unknown text variant "${id}" (supported prefixes: native, polish, llm-tts)`,
    };
  }

  if (id === 'native' || id === 'polish') {
    return parseTextVariant(`${id}:${DEFAULT_TEXT_MODEL}`);
  }
  if (id === 'llm-tts') {
    return parseTextVariant('llm-tts:gemini-4-helium');
  }
  if (LIVE_MODELS_BY_ID.has(id as LiveModelId)) {
    const spec = LIVE_MODELS_BY_ID.get(id as LiveModelId)!;
    if (spec.pipeline === 'llm-tts') return parseTextVariant(`llm-tts:${id}`);
    if (spec.id === 'apple_offline') {
      return {
        error: 'apple_offline is device-only and cannot be evaluated in the backend harness',
      };
    }
    return {
      error: `livemodel "${id}" uses pipeline "${spec.pipeline}" (audio-only on the server); evaluate it with --tier live instead`,
    };
  }
  return {
    error: `unknown text variant "${id}" (supported: native[:model], polish[:model], llm-tts:<modelId>)`,
  };
}

function mergeGlossaryIntoSpeakerMemory(
  memory: SpeakerMemory | undefined,
  sessionGlossary: string | undefined
): SpeakerMemory {
  const base: SpeakerMemory = memory ?? { vocabulary: [], corrections: [] };
  const glossaryTerms = parseGlossaryTerms(sessionGlossary);
  if (glossaryTerms.length === 0) return base;
  const seen = new Set(base.vocabulary.map((v) => v.toLowerCase()));
  const mergedVocab = [...base.vocabulary];
  for (const term of glossaryTerms) {
    const key = term.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      mergedVocab.push(term);
    }
  }
  return { vocabulary: mergedVocab, corrections: base.corrections };
}

/**
 * Polish runs through `polishRegisterTranslation`, which does not accept a
 * separate `speakerMemory`; merge session glossary terms into the partner
 * profile's copy-through glossary so `native`, `polish`, and `llm-tts` all see
 * the same session terminology without mutating the eval case.
 */
function mergeGlossaryIntoPartnerProfile(
  profile: ResolvedEvalCase['partnerProfile'],
  sessionGlossary: string | undefined
): ResolvedEvalCase['partnerProfile'] {
  const glossaryTerms = parseGlossaryTerms(sessionGlossary);
  if (glossaryTerms.length === 0) return profile;
  const base = profile ?? {
    politeParticle: 'none' as const,
    register: 'casual' as const,
    customGlossary: {},
  };
  const seen = new Set(
    [
      ...Object.keys(base.customGlossary),
      ...Object.values(base.customGlossary),
    ].map((term) => term.toLowerCase())
  );
  const customGlossary: Record<string, string> = { ...base.customGlossary };
  let changed = false;
  for (const rawTerm of glossaryTerms) {
    const term = rawTerm.trim();
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    customGlossary[term] = term;
    changed = true;
  }
  if (!changed) return profile;
  return { ...base, customGlossary };
}

function resolveLlmProviders(spec: LiveModelSpec): {
  primaryProvider: 'gemini' | 'anthropic' | 'openrouter';
  fallbackProvider: 'gemini' | 'anthropic' | 'openrouter' | null;
} {
  const primaryProvider =
    spec.provider === 'anthropic'
      ? ('anthropic' as const)
      : spec.provider === 'openrouter'
      ? ('openrouter' as const)
      : ('gemini' as const);
  const fallbackProvider: 'gemini' | 'anthropic' | 'openrouter' | null =
    spec.fallbackProvider === 'anthropic'
      ? 'anthropic'
      : spec.fallbackProvider === 'openrouter'
      ? 'openrouter'
      : spec.fallbackProvider === 'gemini'
      ? 'gemini'
      : null;
  return { primaryProvider, fallbackProvider };
}

function classifyError(err: unknown): {
  category: NonNullable<TranslationAttemptResult['error']>['category'];
  message: string;
} {
  const message = err instanceof Error ? err.message : String(err);
  if (/not configured|API_KEY_INVALID|PERMISSION_DENIED|\b401\b|\b403\b|authentication_error|permission_error|invalid.*api.?key|invalid.*bearer/i.test(message)) {
    return { category: 'config', message };
  }
  if (/timed out|timeout|stalled/i.test(message)) {
    return { category: 'timeout', message };
  }
  return { category: 'provider_error', message };
}

export async function runTextVariant(params: {
  variant: TextVariantSpec;
  evalCase: ResolvedEvalCase;
  deps?: TextAdapterDeps;
}): Promise<TranslationAttemptResult> {
  const { variant, evalCase, deps } = params;
  const startedAt = Date.now();
  const effectiveSpeakerMemory = mergeGlossaryIntoSpeakerMemory(
    evalCase.speakerMemory,
    evalCase.sessionGlossary
  );
  try {
    if (variant.kind === 'native') {
      const result = await generateNativeTranslation({
        text: evalCase.sourceText,
        sourceLang: evalCase.sourceLang,
        targetLang: evalCase.targetLang,
        partnerLanguage: evalCase.partnerLanguage,
        tone: evalCase.tone,
        speakerGender: evalCase.speakerGender,
        contextHistory: evalCase.context,
        speakerMemory: effectiveSpeakerMemory,
        partnerProfile: evalCase.partnerProfile,
        primaryModel: variant.apiModelId,
        fallbackModel: variant.apiModelId,
        aiClient: deps?.aiClient,
      });
      return {
        outputText: result.translation?.trim() ?? '',
        status: result.status,
        modelUsed: variant.apiModelId,
        durationMs: Date.now() - startedAt,
      };
    }

    if (variant.kind === 'polish') {
      const result = await polishRegisterTranslation({
        sourceText: evalCase.sourceText,
        sourceLang: evalCase.sourceLang,
        targetLang: evalCase.targetLang,
        tone: evalCase.tone,
        speakerGender: evalCase.speakerGender,
        partnerLanguage: evalCase.partnerLanguage,
        partnerProfile: mergeGlossaryIntoPartnerProfile(
          evalCase.partnerProfile,
          evalCase.sessionGlossary
        ),
        verifiedContext: evalCase.context,
        primaryModel: variant.apiModelId,
        fallbackModel: variant.apiModelId,
        aiClient: deps?.aiClient,
      });
      return {
        outputText: result.translation.trim(),
        status: 'translated',
        modelUsed: result.model,
        durationMs: Date.now() - startedAt,
      };
    }

    // llm-tts streaming turn translation via the shared production prompt builder.
    const liveModelId = variant.liveModelId;
    if (!liveModelId) {
      return {
        outputText: '',
        error: {
          category: 'config',
          message: 'llm-tts variant is missing a liveModelId.',
        },
        durationMs: Date.now() - startedAt,
      };
    }
    const spec = getLiveModelSpec(liveModelId);
    const speakerGender = resolveSonioxFastSpeakerGender({
      sourceLang: evalCase.sourceLang,
      enSpeakerGender: evalCase.enSpeakerGender,
      thSpeakerGender: evalCase.thSpeakerGender,
    });
    const directionLock: 'to-th' | 'to-partner' =
      evalCase.targetLang === 'th' ? 'to-th' : 'to-partner';
    const { systemInstruction, turnPrompt } = buildLiveLlmTurnPrompts({
      partnerLang: evalCase.partnerLanguage,
      partnerProfile: evalCase.partnerProfile,
      tone: evalCase.tone,
      enSpeakerGender: evalCase.enSpeakerGender,
      thSpeakerGender: evalCase.thSpeakerGender,
      enSpeakerName: evalCase.enSpeakerName,
      thSpeakerName: evalCase.thSpeakerName,
      speakerMemory: effectiveSpeakerMemory,
      scenePreset: evalCase.scenePreset,
      directionLock,
      text: evalCase.sourceText,
      sourceLang: evalCase.sourceLang,
      targetLang: evalCase.targetLang,
      speakerGender,
      recentContext: evalCase.context,
      maxContextTurns: 3,
    });
    const { primaryProvider, fallbackProvider } = resolveLlmProviders(spec);
    const result = await streamLiveTextTranslation({
      systemInstruction,
      turnPrompt,
      recentContext: evalCase.context,
      sourceText: evalCase.sourceText,
      targetLang: evalCase.targetLang,
      primaryProvider,
      primaryModel: spec.apiModelId,
      primaryThinkingLevel: spec.geminiThinkingLevel
        ? toGeminiThinkingLevel(spec.geminiThinkingLevel)
        : undefined,
      anthropicThinkingMode: spec.anthropicThinkingMode,
      openrouterServiceTier: spec.openrouterServiceTier,
      maxOutputTokens: spec.maxOutputTokens,
      fallbackProvider,
      fallbackModel: spec.fallbackModelId,
      fallbackThinkingLevel: spec.fallbackThinkingLevel
        ? toGeminiThinkingLevel(spec.fallbackThinkingLevel)
        : undefined,
      maxContextTurns: 3,
      maxContextCharsPerSide: 160,
      openTimeoutMs: spec.openTimeoutMs,
      firstChunkTimeoutMs: spec.firstChunkTimeoutMs,
      fallbackOpenTimeoutMs: spec.fallbackOpenTimeoutMs,
      fallbackFirstChunkTimeoutMs: spec.fallbackFirstChunkTimeoutMs,
      chunkStallTimeoutMs: spec.chunkStallTimeoutMs,
      onTextDelta: () => {},
      aiClient: deps?.aiClient as unknown as Parameters<
        typeof streamLiveTextTranslation
      >[0]['aiClient'],
      anthropicStreamOpener: deps?.anthropicStreamOpener,
      openrouterStreamOpener: deps?.openrouterStreamOpener,
    });
    return {
      outputText: result.fullText.trim(),
      status: result.producedOutput ? 'translated' : undefined,
      modelUsed: result.model,
      usedFallback: result.usedFallback,
      ttftMs: result.ttftMs,
      durationMs: result.durationMs ?? Date.now() - startedAt,
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    if (err instanceof TranslationGuardrailError) {
      return {
        outputText: '',
        modelUsed: variant.apiModelId,
        durationMs,
        error: { category: 'guardrail', message: err.message },
        guardrailRejection: {
          reason: err.reason,
          ...(err.detail ? { detail: err.detail } : {}),
        },
      };
    }
    return {
      outputText: '',
      modelUsed: variant.apiModelId,
      durationMs,
      error: classifyError(err),
    };
  }
}
