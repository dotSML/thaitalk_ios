import type {
  AnthropicThinkingMode,
  LiveLlmModelId,
  LiveModelId,
  LiveModelProvider,
  LivePipelineKind,
  LivePresetId,
  LiveSttBackend,
  LiveThinkingLevel,
  LiveTtsBackend,
  OpenRouterServiceTier,
} from '../types/translator.ts';
import {
  DEFAULT_LIVE_STT,
  getLiveSttSessionPrefix,
  parseLiveStt,
} from './liveSttModels.ts';

export type {
  AnthropicThinkingMode,
  LiveLlmModelId,
  LiveModelId,
  LiveModelProvider,
  LivePipelineKind,
  LivePresetId,
  LiveSttBackend,
  LiveThinkingLevel,
  LiveTtsBackend,
  OpenRouterServiceTier,
};

export interface LiveModelSpec {
  id: LiveModelId;
  apiModelId: string;
  provider: LiveModelProvider;
  providerLabel: string;
  shortLabel: string;
  fullLabel: string;
  tier: 'fastest' | 'fast' | 'balanced' | 'quality';
  pipeline: LivePipelineKind;
  supportsTtsSelection: boolean;
  supportsSttSelection: boolean;
  supportsGathering: boolean;
  supportsToneAndMemory: boolean;
  experimental?: boolean;
  requiredProviders: readonly LiveModelProvider[];
  geminiThinkingLevel?: LiveThinkingLevel;
  anthropicThinkingMode?: AnthropicThinkingMode;
  openrouterServiceTier?: OpenRouterServiceTier;
  maxOutputTokens?: number;
  openTimeoutMs: number;
  firstChunkTimeoutMs: number;
  chunkStallTimeoutMs: number;
  fallbackModelId: string | null;
  fallbackProvider: LiveModelProvider | null;
  fallbackThinkingLevel?: LiveThinkingLevel;
  fallbackOpenTimeoutMs?: number;
  fallbackFirstChunkTimeoutMs?: number;
}

export interface LiveLlmModelSpec extends LiveModelSpec {
  id: LiveLlmModelId;
  provider: 'gemini' | 'anthropic' | 'openrouter';
  pipeline: 'llm-tts';
  supportsTtsSelection: true;
  supportsSttSelection: true;
  supportsGathering: true;
  supportsToneAndMemory: true;
}

export const DEFAULT_LIVE_MODEL: LiveModelId = 'soniox_gemini_polish';

const SONIOX_STS_V6_SPEC: LiveModelSpec = Object.freeze({
  id: 'soniox_sts_v6',
  apiModelId: 'stt-rt-v6',
  provider: 'soniox',
  providerLabel: 'Soniox',
  shortLabel: 'STS v6',
  fullLabel: 'Soniox STS v6',
  tier: 'fastest',
  pipeline: 'soniox-direct',
  supportsTtsSelection: true,
  supportsSttSelection: false,
  supportsGathering: true,
  supportsToneAndMemory: false,
  requiredProviders: Object.freeze(['soniox'] as const),
  openTimeoutMs: 6500,
  firstChunkTimeoutMs: 6500,
  chunkStallTimeoutMs: 5000,
  fallbackModelId: null,
  fallbackProvider: null,
});

const SONIOX_GEMINI_POLISH_SPEC: LiveModelSpec = Object.freeze({
  id: 'soniox_gemini_polish',
  apiModelId: 'stt-rt-v6+gemini-3.5-flash-lite',
  provider: 'soniox',
  providerLabel: 'Soniox + Gemini',
  shortLabel: 'Polish',
  fullLabel: 'Soniox + Gemini Register Polish',
  tier: 'balanced',
  pipeline: 'soniox-gemini-polish',
  supportsTtsSelection: true,
  supportsSttSelection: false,
  supportsGathering: true,
  supportsToneAndMemory: true,
  requiredProviders: Object.freeze(['soniox'] as const),
  geminiThinkingLevel: 'minimal',
  openTimeoutMs: 6500,
  firstChunkTimeoutMs: 6500,
  chunkStallTimeoutMs: 5000,
  fallbackModelId: null,
  fallbackProvider: null,
});

const GEMINI_LIVE_TRANSLATE_SPEC: LiveModelSpec = Object.freeze({
  id: 'gemini_live_translate',
  apiModelId: 'gemini-3.5-live-translate-preview',
  provider: 'gemini',
  providerLabel: 'Gemini 3.5',
  shortLabel: 'Live Translate',
  fullLabel: 'Gemini Live Translate',
  tier: 'balanced',
  pipeline: 'gemini-live-translate',
  supportsTtsSelection: false,
  supportsSttSelection: false,
  supportsGathering: false,
  supportsToneAndMemory: true,
  requiredProviders: Object.freeze(['gemini'] as const),
  openTimeoutMs: 10000,
  firstChunkTimeoutMs: 12000,
  chunkStallTimeoutMs: 10000,
  fallbackModelId: null,
  fallbackProvider: null,
});

const APPLE_OFFLINE_SPEC: LiveModelSpec = Object.freeze({
  id: 'apple_offline',
  apiModelId: 'apple-translation-session',
  provider: 'apple',
  providerLabel: 'Apple On-Device',
  shortLabel: 'Offline',
  fullLabel: 'Apple On-Device Offline',
  tier: 'fastest',
  pipeline: 'apple-offline',
  supportsTtsSelection: false,
  supportsSttSelection: false,
  supportsGathering: false,
  supportsToneAndMemory: true,
  requiredProviders: Object.freeze([] as const),
  openTimeoutMs: 1000,
  firstChunkTimeoutMs: 1000,
  chunkStallTimeoutMs: 1000,
  fallbackModelId: null,
  fallbackProvider: null,
});

const SONIOX_DIRECT_SPEC: LiveModelSpec = Object.freeze({
  id: 'soniox-direct',
  apiModelId: 'stt-rt-v6',
  provider: 'soniox',
  providerLabel: 'Soniox',
  shortLabel: 'Direct',
  fullLabel: 'Soniox Direct',
  tier: 'fastest',
  pipeline: 'soniox-direct',
  supportsTtsSelection: true,
  supportsSttSelection: false,
  supportsGathering: false,
  supportsToneAndMemory: false,
  requiredProviders: Object.freeze(['soniox'] as const),
  openTimeoutMs: 6500,
  firstChunkTimeoutMs: 6500,
  chunkStallTimeoutMs: 5000,
  fallbackModelId: 'gemini-4-hydrogen',
  fallbackProvider: 'gemini',
  fallbackThinkingLevel: 'minimal',
  fallbackOpenTimeoutMs: 8500,
  fallbackFirstChunkTimeoutMs: 9000,
});

const GEMINI_LIVE_1_SPEC: LiveModelSpec = Object.freeze({
  id: 'gemini-live-1',
  apiModelId: 'gemini-live-1',
  provider: 'gemini',
  providerLabel: 'Gemini',
  shortLabel: 'Live 1',
  fullLabel: 'Gemini Live 1',
  tier: 'balanced',
  pipeline: 'gemini-live-native',
  supportsTtsSelection: false,
  supportsSttSelection: true,
  supportsGathering: false,
  supportsToneAndMemory: true,
  requiredProviders: Object.freeze(['gemini'] as const),
  openTimeoutMs: 9500,
  firstChunkTimeoutMs: 10000,
  chunkStallTimeoutMs: 7500,
  fallbackModelId: 'gemini-4-live',
  fallbackProvider: 'gemini',
  fallbackOpenTimeoutMs: 9500,
  fallbackFirstChunkTimeoutMs: 10000,
});

const GEMINI_LIVE_1_FULL_SPEC: LiveModelSpec = Object.freeze({
  id: 'gemini-live-1-full',
  apiModelId: 'gemini-live-1',
  provider: 'gemini',
  providerLabel: 'Gemini',
  shortLabel: 'Live 1 Full',
  fullLabel: 'Gemini Live 1 Full',
  tier: 'balanced',
  pipeline: 'gemini-live-native-full',
  supportsTtsSelection: false,
  supportsSttSelection: false,
  supportsGathering: false,
  supportsToneAndMemory: true,
  requiredProviders: Object.freeze(['gemini'] as const),
  openTimeoutMs: 12000,
  firstChunkTimeoutMs: 12000,
  chunkStallTimeoutMs: 10000,
  fallbackModelId: null,
  fallbackProvider: null,
});

const GEMINI_LIVE_DUPLEX_1_SPEC: LiveModelSpec = Object.freeze({
  id: 'gemini-live-duplex-1',
  apiModelId: 'gemini-live-duplex-1',
  provider: 'gemini',
  providerLabel: 'Gemini',
  shortLabel: 'Duplex 1',
  fullLabel: 'Gemini Live Duplex 1 (Beta)',
  tier: 'balanced',
  pipeline: 'gemini-live-duplex',
  supportsTtsSelection: false,
  supportsSttSelection: false,
  supportsGathering: false,
  supportsToneAndMemory: true,
  experimental: true,
  requiredProviders: Object.freeze(['gemini'] as const),
  openTimeoutMs: 12000,
  firstChunkTimeoutMs: 15000,
  chunkStallTimeoutMs: 10000,
  fallbackModelId: null,
  fallbackProvider: null,
});

const GEMINI_4_HYDROGEN_SPEC: LiveLlmModelSpec = Object.freeze({
  id: 'gemini-4-hydrogen',
  apiModelId: 'gemini-4-hydrogen',
  provider: 'gemini',
  providerLabel: 'Gemini 4',
  shortLabel: 'Hydrogen',
  fullLabel: 'Gemini 4 Hydrogen',
  tier: 'balanced',
  pipeline: 'llm-tts',
  supportsTtsSelection: true,
  supportsSttSelection: true,
  supportsGathering: true,
  supportsToneAndMemory: true,
  requiredProviders: Object.freeze(['gemini'] as const),
  geminiThinkingLevel: 'low',
  openTimeoutMs: 9500,
  firstChunkTimeoutMs: 10000,
  chunkStallTimeoutMs: 7500,
  fallbackModelId: 'gemini-3.5-flash-lite',
  fallbackProvider: 'gemini',
  fallbackThinkingLevel: 'minimal',
  fallbackOpenTimeoutMs: 8500,
  fallbackFirstChunkTimeoutMs: 9000,
});

const GEMINI_4_NEON_SPEC: LiveLlmModelSpec = Object.freeze({
  id: 'gemini-4-neon',
  apiModelId: 'gemini-4-neon',
  provider: 'gemini',
  providerLabel: 'Gemini 4',
  shortLabel: 'Neon',
  fullLabel: 'Gemini 4 Neon',
  tier: 'quality',
  pipeline: 'llm-tts',
  supportsTtsSelection: true,
  supportsSttSelection: true,
  supportsGathering: true,
  supportsToneAndMemory: true,
  requiredProviders: Object.freeze(['gemini'] as const),
  geminiThinkingLevel: 'low',
  openTimeoutMs: 11500,
  firstChunkTimeoutMs: 13500,
  chunkStallTimeoutMs: 8000,
  fallbackModelId: 'gemini-4-hydrogen',
  fallbackProvider: 'gemini',
  fallbackThinkingLevel: 'low',
  fallbackOpenTimeoutMs: 9500,
  fallbackFirstChunkTimeoutMs: 10000,
});

const CLAUDE_HAIKU_5_5_SPEC: LiveLlmModelSpec = Object.freeze({
  id: 'claude-haiku-5-5',
  apiModelId: 'claude-haiku-5-5',
  provider: 'anthropic',
  providerLabel: 'Claude',
  shortLabel: 'Haiku 5.5',
  fullLabel: 'Claude Haiku 5.5',
  tier: 'fast',
  pipeline: 'llm-tts',
  supportsTtsSelection: true,
  supportsSttSelection: true,
  supportsGathering: true,
  supportsToneAndMemory: true,
  requiredProviders: Object.freeze(['anthropic'] as const),
  anthropicThinkingMode: 'disabled',
  maxOutputTokens: 1024,
  openTimeoutMs: 9500,
  firstChunkTimeoutMs: 10000,
  chunkStallTimeoutMs: 7500,
  fallbackModelId: 'gemini-4-hydrogen',
  fallbackProvider: 'gemini',
  fallbackThinkingLevel: 'low',
  fallbackOpenTimeoutMs: 9500,
  fallbackFirstChunkTimeoutMs: 10000,
});

const GPT_6_LUNA_FAST_SPEC: LiveLlmModelSpec = Object.freeze({
  id: 'gpt-6-luna-fast',
  // OpenRouter serves GPT-6 Luna under the regular `openai/gpt-6-luna` slug;
  // the "Fast" tier is selected with top-level `service_tier: "priority"`.
  apiModelId: 'openai/gpt-6-luna',
  provider: 'openrouter',
  providerLabel: 'OpenRouter',
  shortLabel: 'Luna Fast',
  fullLabel: 'GPT 6 Luna Fast',
  tier: 'fast',
  pipeline: 'llm-tts',
  supportsTtsSelection: true,
  supportsSttSelection: true,
  supportsGathering: true,
  supportsToneAndMemory: true,
  requiredProviders: Object.freeze(['openrouter'] as const),
  openrouterServiceTier: 'priority',
  maxOutputTokens: 1024,
  openTimeoutMs: 9500,
  firstChunkTimeoutMs: 10000,
  chunkStallTimeoutMs: 7500,
  fallbackModelId: 'gemini-4-hydrogen',
  fallbackProvider: 'gemini',
  fallbackThinkingLevel: 'low',
  fallbackOpenTimeoutMs: 9500,
  fallbackFirstChunkTimeoutMs: 10000,
});

export const LIVE_MODELS: readonly LiveModelSpec[] = Object.freeze([
  SONIOX_STS_V6_SPEC,
  SONIOX_GEMINI_POLISH_SPEC,
  GEMINI_LIVE_TRANSLATE_SPEC,
  APPLE_OFFLINE_SPEC,
  SONIOX_DIRECT_SPEC,
  GEMINI_LIVE_1_SPEC,
  GEMINI_LIVE_1_FULL_SPEC,
  GEMINI_LIVE_DUPLEX_1_SPEC,
  GEMINI_4_HYDROGEN_SPEC,
  GEMINI_4_NEON_SPEC,
  CLAUDE_HAIKU_5_5_SPEC,
  GPT_6_LUNA_FAST_SPEC,
]);

export const LIVE_LLM_MODELS: readonly LiveLlmModelSpec[] = Object.freeze([
  GEMINI_4_HYDROGEN_SPEC,
  GEMINI_4_NEON_SPEC,
  CLAUDE_HAIKU_5_5_SPEC,
  GPT_6_LUNA_FAST_SPEC,
]);

export const LIVE_MODEL_MAP: ReadonlyMap<LiveModelId, LiveModelSpec> = new Map(
  LIVE_MODELS.map((spec) => [spec.id, spec])
);

const LIVE_MODEL_ID_SET: ReadonlySet<string> = new Set(
  LIVE_MODELS.map((spec) => spec.id)
);

const LIVE_LLM_MODEL_ID_SET: ReadonlySet<string> = new Set(
  LIVE_LLM_MODELS.map((spec) => spec.id)
);

const LIVE_MODEL_ALIASES: ReadonlyMap<string, LiveModelId> = new Map([
  ['default', 'soniox_gemini_polish'],
  ['polish', 'soniox_gemini_polish'],
  ['soniox-gemini-polish', 'soniox_gemini_polish'],
  ['soniox_sts_v6', 'soniox_sts_v6'],
  ['soniox-sts-v6', 'soniox_sts_v6'],
  ['fast', 'soniox_sts_v6'],
  ['soniox', 'soniox_sts_v6'],
  ['soniox-fast', 'soniox_sts_v6'],
  ['regular', 'gemini_live_translate'],
  ['gemini-live-translate', 'gemini_live_translate'],
  ['gemini-live', 'gemini_live_translate'],
  ['gemini-live-native', 'gemini-live-1'],
  ['gemini-live-1', 'gemini-live-1'],
  ['live-1', 'gemini-live-1'],
  ['live1', 'gemini-live-1'],
  ['gemini-4-live', 'gemini-live-1'],
  ['gemini-live-1-full', 'gemini-live-1-full'],
  ['gemini-live-1-native', 'gemini-live-1-full'],
  ['live1-full', 'gemini-live-1-full'],
  ['live-1-full', 'gemini-live-1-full'],
  ['gemini-live-full', 'gemini-live-1-full'],
  ['gemini-live-duplex-1', 'gemini-live-duplex-1'],
  ['gemini-live-duplex', 'gemini-live-duplex-1'],
  ['live-duplex-1', 'gemini-live-duplex-1'],
  ['duplex', 'gemini-live-duplex-1'],
  ['duplex-1', 'gemini-live-duplex-1'],
  ['duplex1', 'gemini-live-duplex-1'],
  ['apple_offline', 'apple_offline'],
  ['apple-offline', 'apple_offline'],
  ['offline', 'apple_offline'],
  ['soniox-direct', 'soniox-direct'],
  ['hydrogen', 'gemini-4-hydrogen'],
  ['neon', 'gemini-4-neon'],
  ['haiku', 'claude-haiku-5-5'],
  ['claude', 'claude-haiku-5-5'],
  ['luna', 'gpt-6-luna-fast'],
  ['luna-fast', 'gpt-6-luna-fast'],
  ['gpt-6-luna', 'gpt-6-luna-fast'],
  ['gpt-6-luna-fast', 'gpt-6-luna-fast'],
  ['openai/gpt-6-luna', 'gpt-6-luna-fast'],
  ['openrouter', 'gpt-6-luna-fast'],
]);

export function isLiveModelId(value: unknown): value is LiveModelId {
  return typeof value === 'string' && LIVE_MODEL_ID_SET.has(value);
}

export function isLiveLlmModelId(value: unknown): value is LiveLlmModelId {
  return typeof value === 'string' && LIVE_LLM_MODEL_ID_SET.has(value);
}

export function parseLiveModel(value: unknown): LiveModelId {
  if (typeof value !== 'string') return DEFAULT_LIVE_MODEL;
  const normalized = value.trim().toLowerCase();
  if (isLiveModelId(normalized)) return normalized;
  return LIVE_MODEL_ALIASES.get(normalized) ?? DEFAULT_LIVE_MODEL;
}

export function getLiveModelSpec(id: LiveModelId): LiveModelSpec {
  if (id === 'gemini-4-live') return GEMINI_LIVE_1_SPEC;
  return LIVE_MODEL_MAP.get(id) ?? SONIOX_GEMINI_POLISH_SPEC;
}

export interface LiveLoadShedConfig {
  modelId: string;
  provider: LiveModelProvider;
  thinkingLevel?: LiveThinkingLevel;
  anthropicThinkingMode?: AnthropicThinkingMode;
  isShed: boolean;
}

/**
 * Resolves the lower-latency MT model/thinking configuration used for `median RTF <= 1`
 * load shedding when a live lane builds queue backlog or exceeds real-time latency:
 * - `gemini-4-neon` -> steps down to `gemini-4-hydrogen` (`minimal` thinking)
 * - `gemini-4-hydrogen` (`low`) -> steps down to `gemini-4-hydrogen` (`minimal` thinking)
 * - `claude-haiku-5-5` -> stays on `claude-haiku-5-5` (already fast / thinking disabled)
 * - `gpt-6-luna-fast` -> stays on `openai/gpt-6-luna` priority tier
 * - Non-LLM models -> pass through unchanged with `isShed: false`
 */
export function resolveLoadShedLiveConfig(
  spec: LiveModelSpec
): LiveLoadShedConfig {
  if (spec.id === 'soniox_gemini_polish') {
    return {
      modelId: 'soniox_gemini_polish',
      provider: 'soniox',
      thinkingLevel: 'minimal',
      isShed: true,
    };
  }
  if (spec.id === 'gemini-4-neon') {
    return {
      modelId: 'gemini-4-hydrogen',
      provider: 'gemini',
      thinkingLevel: 'minimal',
      isShed: true,
    };
  }
  if (spec.id === 'gemini-4-hydrogen') {
    return {
      modelId: 'gemini-4-hydrogen',
      provider: 'gemini',
      thinkingLevel: 'minimal',
      isShed: true,
    };
  }
  return {
    modelId: spec.apiModelId,
    provider: spec.provider,
    ...(spec.geminiThinkingLevel ? { thinkingLevel: 'minimal' as const } : {}),
    ...(spec.anthropicThinkingMode
      ? { anthropicThinkingMode: 'disabled' as const }
      : {}),
    isShed: false,
  };
}

export interface LiveTtsSpec {
  id: LiveTtsBackend;
  provider: 'gemini' | 'soniox';
  label: string;
  shortLabel: string;
}

export const DEFAULT_LIVE_TTS: LiveTtsBackend = 'soniox-tts-rt-v2';

const GEMINI_3_8_TTS_SPEC: LiveTtsSpec = Object.freeze({
  id: 'gemini-3.8-tts',
  provider: 'gemini',
  label: 'Gemini 3.8',
  shortLabel: 'Gemini 3.8',
});

const SONIOX_TTS_RT_V2_SPEC: LiveTtsSpec = Object.freeze({
  id: 'soniox-tts-rt-v2',
  provider: 'soniox',
  label: 'Soniox',
  shortLabel: 'Soniox',
});

export const LIVE_TTS_OPTIONS: readonly LiveTtsSpec[] = Object.freeze([
  GEMINI_3_8_TTS_SPEC,
  SONIOX_TTS_RT_V2_SPEC,
]);

export const LIVE_TTS_MAP: ReadonlyMap<LiveTtsBackend, LiveTtsSpec> = new Map(
  LIVE_TTS_OPTIONS.map((spec) => [spec.id, spec])
);

const LIVE_TTS_ID_SET: ReadonlySet<string> = new Set(
  LIVE_TTS_OPTIONS.map((spec) => spec.id)
);

const LIVE_TTS_ALIASES: ReadonlyMap<string, LiveTtsBackend> = new Map([
  ['gemini', 'gemini-3.8-tts'],
  ['gemini-3.8', 'gemini-3.8-tts'],
  ['gemini3.8', 'gemini-3.8-tts'],
  ['soniox', 'soniox-tts-rt-v2'],
  ['soniox-tts', 'soniox-tts-rt-v2'],
]);

export function isLiveTtsBackend(value: unknown): value is LiveTtsBackend {
  return typeof value === 'string' && LIVE_TTS_ID_SET.has(value);
}

export function parseLiveTts(value: unknown): LiveTtsBackend {
  if (typeof value !== 'string') return DEFAULT_LIVE_TTS;
  const normalized = value.trim().toLowerCase();
  if (isLiveTtsBackend(normalized)) return normalized;
  return LIVE_TTS_ALIASES.get(normalized) ?? DEFAULT_LIVE_TTS;
}

export function getLiveTtsSpec(id: LiveTtsBackend): LiveTtsSpec {
  return LIVE_TTS_MAP.get(id) ?? SONIOX_TTS_RT_V2_SPEC;
}

export interface LivePresetSpec {
  id: LivePresetId;
  liveModel: LiveModelId;
  liveTts?: LiveTtsBackend;
}

const FAST_LIVE_PRESET_SPEC: LivePresetSpec = Object.freeze({
  id: 'fast',
  liveModel: 'soniox_sts_v6',
  liveTts: 'soniox-tts-rt-v2',
});

const REGULAR_LIVE_PRESET_SPEC: LivePresetSpec = Object.freeze({
  id: 'regular',
  liveModel: 'gemini_live_translate',
});

const PRO_LIVE_PRESET_SPEC: LivePresetSpec = Object.freeze({
  id: 'pro',
  liveModel: 'soniox_gemini_polish',
  liveTts: 'soniox-tts-rt-v2',
});

export const LIVE_PRESETS: readonly LivePresetSpec[] = Object.freeze([
  FAST_LIVE_PRESET_SPEC,
  REGULAR_LIVE_PRESET_SPEC,
  PRO_LIVE_PRESET_SPEC,
]);

export const LIVE_PRESET_MAP: ReadonlyMap<LivePresetId, LivePresetSpec> =
  new Map(LIVE_PRESETS.map((spec) => [spec.id, spec]));

export function getLivePresetSpec(id: LivePresetId): LivePresetSpec {
  return LIVE_PRESET_MAP.get(id) ?? PRO_LIVE_PRESET_SPEC;
}

export function detectMatchingLivePreset(
  liveModel: LiveModelId,
  liveTts: LiveTtsBackend
): LivePresetId | null {
  for (const preset of LIVE_PRESETS) {
    if (preset.liveModel !== liveModel) continue;
    if (preset.liveTts === undefined || preset.liveTts === liveTts) {
      return preset.id;
    }
  }
  return null;
}

export function supportsLiveSttSelection(spec: LiveModelSpec): boolean {
  return spec.supportsSttSelection;
}

export function buildLiveSessionModelName(
  modelId: LiveModelId,
  textOnly: boolean,
  ttsBackend: LiveTtsBackend = DEFAULT_LIVE_TTS,
  sttBackend: LiveSttBackend = DEFAULT_LIVE_STT
): string {
  const spec = getLiveModelSpec(modelId);
  if (spec.id === 'gemini-live-duplex-1') {
    return 'gemini-live-duplex-1';
  }
  if (spec.id === 'gemini-live-1-full') {
    return 'gemini-live-1-full';
  }
  if (spec.pipeline === 'gemini-live-translate') {
    return textOnly
      ? 'soniox-stt-rt-v6+gemini_live_translate-text'
      : 'gemini-live-translate';
  }
  if (spec.pipeline === 'apple-offline') {
    return textOnly ? 'apple_offline-text' : 'apple_offline';
  }
  if (spec.id === 'gemini-live-1') {
    const sttModel = getLiveSttSessionPrefix(parseLiveStt(sttBackend));
    return textOnly
      ? `${sttModel}+gemini-4-hydrogen-text`
      : `${sttModel}+gemini-live-1`;
  }
  const resolvedTts = parseLiveTts(ttsBackend);
  const sttModel = spec.supportsSttSelection
    ? getLiveSttSessionPrefix(parseLiveStt(sttBackend))
    : getLiveSttSessionPrefix('soniox-stt-rt-v6');
  return textOnly
    ? `${sttModel}+${spec.id}-text`
    : `${sttModel}+${spec.id}+${resolvedTts}`;
}
