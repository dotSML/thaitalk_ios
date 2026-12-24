import type { LiveModelId } from '../../../server/shared/types/translator.ts';
import {
  LIVE_MODELS,
  getLiveModelSpec,
  isLiveModelId,
} from '../../../server/shared/utils/liveModels.ts';
import type {
  EvalTier,
  EvalVariantInfo,
  ProviderKeyName,
} from '../types.ts';
import {
  allLlmTtsLiveModelIds,
  parseTextVariant,
  type TextVariantSpec,
} from './textAdapters.ts';

export interface ResolvedVariantSpec {
  info: EvalVariantInfo;
  text?: TextVariantSpec;
  liveModelId?: LiveModelId;
}

export const DEFAULT_TEXT_VARIANT_IDS = [
  'polish',
  'native',
  'llm-tts:gemini-4-helium',
] as const;

export const DEFAULT_LIVE_VARIANT_IDS: readonly LiveModelId[] = [
  'soniox_gemini_polish',
];

const LIVE_MODEL_IDS: readonly LiveModelId[] = LIVE_MODELS.map(
  (spec) => spec.id
);

function isProviderKeyName(value: string): value is ProviderKeyName {
  return (
    value === 'gemini' ||
    value === 'soniox' ||
    value === 'anthropic' ||
    value === 'openrouter'
  );
}

function collectRequiredProviderKeys(
  requiredProviders: readonly string[],
  provider: string
): ProviderKeyName[] {
  const requiresKeys: ProviderKeyName[] = [];
  for (const candidate of requiredProviders) {
    if (isProviderKeyName(candidate) && !requiresKeys.includes(candidate)) {
      requiresKeys.push(candidate);
    }
  }
  if (
    requiresKeys.length === 0 &&
    provider !== 'apple' &&
    isProviderKeyName(provider)
  ) {
    requiresKeys.push(provider);
  }
  return requiresKeys;
}

export function parseLiveVariant(rawId: string): {
  variant?: ResolvedVariantSpec;
  error?: string;
} {
  const id = rawId.trim();
  if (!id) return { error: 'empty live variant id' };
  if (!isLiveModelId(id)) {
    return {
      error: `unknown live model id "${id}" (available: ${LIVE_MODEL_IDS.join(', ')})`,
    };
  }
  const spec = getLiveModelSpec(id);
  if (spec.pipeline === 'apple-offline') {
    return {
      error:
        'apple_offline runs on-device in the iOS app and cannot be evaluated in the backend harness',
    };
  }
  const requiresKeys = collectRequiredProviderKeys(
    spec.requiredProviders,
    spec.provider
  );
  return {
    variant: {
      info: {
        id: spec.id,
        tier: 'live',
        kind: 'live',
        label: `${spec.fullLabel} (live audio)`,
        stages: `asr+${spec.pipeline}`,
        requiresKeys,
        liveModelId: spec.id,
      },
      liveModelId: spec.id,
    },
  };
}

function expandSelectionTokens(tokens: string[], tier: EvalTier): string[] {
  const out: string[] = [];
  for (const rawToken of tokens) {
    const token = rawToken.trim();
    if (!token) continue;
    if (token === 'default') {
      if (tier === 'text') {
        out.push(...DEFAULT_TEXT_VARIANT_IDS);
      } else {
        out.push(...DEFAULT_LIVE_VARIANT_IDS);
      }
      continue;
    }
    if (token === 'all') {
      if (tier === 'text') {
        out.push('native', 'polish');
        for (const modelId of allLlmTtsLiveModelIds()) {
          out.push(`llm-tts:${modelId}`);
        }
      } else {
        for (const modelId of LIVE_MODEL_IDS) {
          const spec = LIVE_MODELS.find((s) => s.id === modelId);
          if (spec && spec.pipeline !== 'apple-offline') out.push(modelId);
        }
      }
      continue;
    }
    out.push(token);
  }
  return out;
}

export function resolveVariantSelection(
  tier: EvalTier,
  tokens: string[]
): { variants: ResolvedVariantSpec[]; errors: string[] } {
  const expanded = expandSelectionTokens(tokens, tier);
  const errors: string[] = [];
  const seen = new Set<string>();
  const variants: ResolvedVariantSpec[] = [];
  for (const token of expanded) {
    if (tier === 'text') {
      const parsed = parseTextVariant(token);
      if (!parsed.variant) {
        errors.push(parsed.error ?? `invalid text variant "${token}"`);
        continue;
      }
      if (seen.has(parsed.variant.info.id)) continue;
      seen.add(parsed.variant.info.id);
      variants.push({ info: parsed.variant.info, text: parsed.variant });
    } else {
      const parsed = parseLiveVariant(token);
      if (!parsed.variant) {
        errors.push(parsed.error ?? `invalid live variant "${token}"`);
        continue;
      }
      if (seen.has(parsed.variant.info.id)) continue;
      seen.add(parsed.variant.info.id);
      variants.push(parsed.variant);
    }
  }
  if (variants.length === 0 && errors.length === 0) {
    errors.push('no variants selected');
  }
  return { variants, errors };
}

export function listAllVariants(tier: EvalTier): EvalVariantInfo[] {
  const { variants } = resolveVariantSelection(tier, ['all']);
  return variants.map((variant) => variant.info);
}

export function listLiveModelIds(): readonly LiveModelId[] {
  return LIVE_MODEL_IDS;
}
