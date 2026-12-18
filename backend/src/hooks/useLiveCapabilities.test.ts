import assert from 'node:assert/strict';
import test from 'node:test';
import type { LiveModelId, LiveSttBackend, LiveTtsBackend } from '../types/translator.ts';
import type { LiveCapabilities } from '../utils/api.ts';
import {
  DEFAULT_LIVE_MODEL,
  DEFAULT_LIVE_TTS,
  LIVE_LLM_MODELS,
  LIVE_MODELS,
  LIVE_TTS_OPTIONS,
} from '../utils/liveModels.ts';
import {
  resolveEffectiveLiveModel,
  resolveEffectiveLiveStt,
  resolveEffectiveLiveTts,
} from './useLiveCapabilities.ts';

function makeCapabilities(
  providers: {
    soniox: boolean;
    gemini: boolean;
    anthropic: boolean;
    openrouter?: boolean;
    apple?: boolean;
  },
  overrides?: {
    defaultModel?: LiveModelId;
    defaultTts?: LiveTtsBackend;
    defaultStt?: LiveSttBackend;
  }
): LiveCapabilities {
  const resolvedProviders = {
    ...providers,
    openrouter: providers.openrouter ?? false,
    apple: providers.apple ?? true,
  };
  return {
    providers: resolvedProviders,
    defaultModel: overrides?.defaultModel ?? DEFAULT_LIVE_MODEL,
    models: LIVE_MODELS.map((spec) => ({
      id: spec.id,
      provider: spec.provider,
      pipeline: spec.pipeline,
      available: resolvedProviders[spec.provider],
      supportsGathering: spec.supportsGathering,
      supportsTtsSelection: spec.supportsTtsSelection,
      supportsSttSelection: spec.supportsSttSelection,
      ...(spec.experimental ? { experimental: true } : {}),
    })),
    defaultTts: overrides?.defaultTts ?? DEFAULT_LIVE_TTS,
    ttsBackends: LIVE_TTS_OPTIONS.map((spec) => ({
      id: spec.id,
      provider: spec.provider,
      available: resolvedProviders[spec.provider],
    })),
    defaultStt: overrides?.defaultStt ?? 'soniox-stt-rt-v6',
    sttBackends: [
      {
        id: 'soniox-stt-rt-v6',
        provider: 'soniox',
        available: resolvedProviders.soniox,
        supportsDiarization: true,
        supportsConfidence: true,
      },
      {
        id: 'gemini-transcribe-live-1',
        provider: 'gemini',
        available: resolvedProviders.gemini,
        supportsDiarization: false,
        supportsConfidence: false,
      },
    ],
    defaultProModel: DEFAULT_LIVE_MODEL,
    proModels: LIVE_LLM_MODELS.map((spec) => ({
      id: spec.id,
      provider: spec.provider,
      available: resolvedProviders[spec.provider],
    })),
  };
}

test('resolveEffectiveLiveModel handles null capabilities for normal and gathering modes without lockout', () => {
  assert.deepEqual(resolveEffectiveLiveModel('soniox-direct', null), {
    effectiveModel: 'soniox-direct',
    isSavedModelUnavailable: false,
    isGatheringFallback: false,
    availableMap: null,
  });

  assert.deepEqual(resolveEffectiveLiveModel('gemini-4-live', null), {
    effectiveModel: 'gemini-live-1',
    isSavedModelUnavailable: false,
    isGatheringFallback: false,
    availableMap: null,
  });

  assert.deepEqual(resolveEffectiveLiveModel('claude-haiku-5-5', null), {
    effectiveModel: 'claude-haiku-5-5',
    isSavedModelUnavailable: false,
    isGatheringFallback: false,
    availableMap: null,
  });

  // In Gathering mode with null capabilities, non-Gathering models fall back to DEFAULT_LIVE_MODEL
  assert.deepEqual(
    resolveEffectiveLiveModel('soniox-direct', null, { gatheringMode: true }),
    {
      effectiveModel: DEFAULT_LIVE_MODEL,
      isSavedModelUnavailable: false,
      isGatheringFallback: true,
      availableMap: null,
    }
  );
  assert.deepEqual(
    resolveEffectiveLiveModel('gemini-4-live', null, { gatheringMode: true }),
    {
      effectiveModel: DEFAULT_LIVE_MODEL,
      isSavedModelUnavailable: false,
      isGatheringFallback: true,
      availableMap: null,
    }
  );
  // Gathering-compatible LLM is preserved as-is
  assert.deepEqual(
    resolveEffectiveLiveModel('claude-haiku-5-5', null, { gatheringMode: true }),
    {
      effectiveModel: 'claude-haiku-5-5',
      isSavedModelUnavailable: false,
      isGatheringFallback: false,
      availableMap: null,
    }
  );
});

test('resolveEffectiveLiveModel keeps savedModel when available across all models', () => {
  const caps = makeCapabilities({
    soniox: true,
    gemini: true,
    anthropic: true,
    openrouter: true,
  });

  for (const spec of LIVE_MODELS) {
    const res = resolveEffectiveLiveModel(spec.id, caps);
    assert.equal(res.effectiveModel, spec.id);
    assert.equal(res.isSavedModelUnavailable, false);
    assert.equal(res.isGatheringFallback, false);
    assert.equal(res.availableMap?.size, LIVE_MODELS.length);
    assert.equal(res.availableMap?.get(spec.id), true);
  }
});

test('resolveEffectiveLiveModel follows exact fallback order when saved model provider key is missing', () => {
  // Missing Anthropic -> falls back to defaultModel (zero-drift Soniox polish)
  const noAnthropic = makeCapabilities({
    soniox: true,
    gemini: true,
    anthropic: false,
  });
  const resHaiku = resolveEffectiveLiveModel('claude-haiku-5-5', noAnthropic);
  assert.equal(resHaiku.effectiveModel, DEFAULT_LIVE_MODEL);
  assert.equal(resHaiku.isSavedModelUnavailable, true);
  assert.equal(resHaiku.isGatheringFallback, false);
  assert.equal(resHaiku.availableMap?.get('claude-haiku-5-5'), false);

  // Missing Gemini -> falls back to available default (zero-drift Soniox polish)
  const noGemini = makeCapabilities({
    soniox: true,
    gemini: false,
    anthropic: true,
  });
  for (const geminiModel of [
    'gemini_live_translate',
    'gemini-4-live',
    'gemini-4-hydrogen',
    'gemini-4-neon',
  ] as const) {
    const res = resolveEffectiveLiveModel(geminiModel, noGemini);
    assert.equal(res.effectiveModel, DEFAULT_LIVE_MODEL);
    assert.equal(res.isSavedModelUnavailable, true);
    assert.equal(res.isGatheringFallback, false);
  }
  // soniox-direct stays available when Gemini is missing
  assert.equal(
    resolveEffectiveLiveModel('soniox-direct', noGemini).effectiveModel,
    'soniox-direct'
  );
  assert.equal(
    resolveEffectiveLiveModel('soniox-direct', noGemini).isSavedModelUnavailable,
    false
  );

  // Soniox-only server -> non-Gathering falls back to the zero-drift Soniox default
  const sonioxOnly = makeCapabilities({
    soniox: true,
    gemini: false,
    anthropic: false,
  });
  for (const unavailableModel of [
    'gemini_live_translate',
    'gemini-4-live',
    'gemini-4-hydrogen',
    'gemini-4-neon',
    'claude-haiku-5-5',
    'gpt-6-luna-fast',
  ] as const) {
    const res = resolveEffectiveLiveModel(unavailableModel, sonioxOnly);
    assert.equal(res.effectiveModel, DEFAULT_LIVE_MODEL);
    assert.equal(res.isSavedModelUnavailable, true);
    assert.equal(res.isGatheringFallback, false);
  }

  // OpenRouter available but Gemini unavailable -> gpt-6-luna-fast remains available
  const openrouterOnlyLlm = makeCapabilities({
    soniox: true,
    gemini: false,
    anthropic: false,
    openrouter: true,
  });
  const resLuna = resolveEffectiveLiveModel(
    'gpt-6-luna-fast',
    openrouterOnlyLlm
  );
  assert.equal(resLuna.effectiveModel, 'gpt-6-luna-fast');
  assert.equal(resLuna.isSavedModelUnavailable, false);
  assert.equal(resLuna.availableMap?.get('gpt-6-luna-fast'), true);

  // Only gemini-4-live available (hypothetically) -> picked before soniox-direct
  const onlyGeminiLive: LiveCapabilities = {
    ...makeCapabilities({ soniox: true, gemini: false, anthropic: false }),
    models: LIVE_MODELS.map((spec) => ({
      id: spec.id,
      provider: spec.provider,
      pipeline: spec.pipeline,
      available: spec.id === 'gemini-live-1' || spec.id === 'soniox-direct',
      supportsGathering: spec.supportsGathering,
      supportsTtsSelection: spec.supportsTtsSelection,
      supportsSttSelection: spec.supportsSttSelection,
      ...(spec.experimental ? { experimental: true } : {}),
    })),
  };
  assert.equal(
    resolveEffectiveLiveModel('gemini-4-hydrogen', onlyGeminiLive).effectiveModel,
    'gemini-live-1'
  );

  // All providers unavailable -> retains savedModel with isSavedModelUnavailable: true
  const none = makeCapabilities({
    soniox: false,
    gemini: false,
    anthropic: false,
  });
  const resNone = resolveEffectiveLiveModel('gemini-4-neon', none);
  assert.equal(resNone.effectiveModel, 'gemini-4-neon');
  assert.equal(resNone.isSavedModelUnavailable, true);
  assert.equal(resNone.isGatheringFallback, false);
});

test('resolveEffectiveLiveModel enforces Gathering LLM pool without clobbering saved non-Gathering model', () => {
  const allCaps = makeCapabilities({
    soniox: true,
    gemini: true,
    anthropic: true,
  });

  // soniox-direct & gemini-4-live in Gathering -> fallback to DEFAULT_LIVE_MODEL (gemini-4-hydrogen)
  for (const nonGatheringModel of ['soniox-direct', 'gemini-4-live'] as const) {
    const res = resolveEffectiveLiveModel(nonGatheringModel, allCaps, {
      gatheringMode: true,
    });
    assert.equal(res.effectiveModel, 'gemini-4-hydrogen');
    assert.equal(res.isGatheringFallback, true);
    assert.equal(res.isSavedModelUnavailable, false);
  }

  // Gemini unavailable, Anthropic available -> Gathering falls back from soniox-direct/gemini-4-live to claude-haiku-5-5
  const noGemini = makeCapabilities({
    soniox: true,
    gemini: false,
    anthropic: true,
  });
  for (const nonGatheringModel of ['soniox-direct', 'gemini-4-live'] as const) {
    const res = resolveEffectiveLiveModel(nonGatheringModel, noGemini, {
      gatheringMode: true,
    });
    assert.equal(res.effectiveModel, 'claude-haiku-5-5');
    assert.equal(res.isGatheringFallback, true);
    assert.equal(res.isSavedModelUnavailable, false);
  }

  // Soniox-only server (no LLM available) in Gathering:
  const sonioxOnly = makeCapabilities({
    soniox: true,
    gemini: false,
    anthropic: false,
    openrouter: false,
  });
  const resDirectGathering = resolveEffectiveLiveModel(
    'soniox-direct',
    sonioxOnly,
    { gatheringMode: true }
  );
  assert.equal(resDirectGathering.effectiveModel, DEFAULT_LIVE_MODEL);
  assert.equal(resDirectGathering.isGatheringFallback, true);
  assert.equal(resDirectGathering.isSavedModelUnavailable, true);

  // OpenRouter available but Gemini/Anthropic unavailable -> Gathering upgrades to gpt-6-luna-fast
  const openrouterGathering = makeCapabilities({
    soniox: true,
    gemini: false,
    anthropic: false,
    openrouter: true,
  });
  const resOpenRouterGathering = resolveEffectiveLiveModel(
    'soniox-direct',
    openrouterGathering,
    { gatheringMode: true }
  );
  assert.equal(resOpenRouterGathering.effectiveModel, 'gpt-6-luna-fast');
  assert.equal(resOpenRouterGathering.isGatheringFallback, true);
  assert.equal(resOpenRouterGathering.isSavedModelUnavailable, false);

  // Saved LLM when no LLM available does NOT fall back to soniox-direct in Gathering mode
  const resNeonGathering = resolveEffectiveLiveModel(
    'gemini-4-neon',
    sonioxOnly,
    { gatheringMode: true }
  );
  assert.equal(resNeonGathering.effectiveModel, 'gemini-4-neon');
  assert.equal(resNeonGathering.isGatheringFallback, false);
  assert.equal(resNeonGathering.isSavedModelUnavailable, true);
});

test('resolveEffectiveLiveTts reports coupled native voice for gemini-4-live without clobbering savedTts', () => {
  // With null capabilities
  assert.deepEqual(
    resolveEffectiveLiveTts('soniox-tts-rt-v2', 'gemini-4-live', null),
    {
      effectiveTts: 'soniox-tts-rt-v2',
      isCoupledNative: true,
      isSavedTtsUnavailable: false,
      availableMap: null,
    }
  );

  // With capabilities where saved TTS provider is missing -> still coupled native, not unavailable
  const noSoniox = makeCapabilities({
    soniox: false,
    gemini: true,
    anthropic: false,
  });
  const resCoupled = resolveEffectiveLiveTts(
    'soniox-tts-rt-v2',
    'gemini-4-live',
    noSoniox
  );
  assert.equal(resCoupled.effectiveTts, 'soniox-tts-rt-v2');
  assert.equal(resCoupled.isCoupledNative, true);
  assert.equal(resCoupled.isSavedTtsUnavailable, false);
  assert.equal(resCoupled.availableMap?.get('gemini-3.8-tts'), true);
  assert.equal(resCoupled.availableMap?.get('soniox-tts-rt-v2'), false);
});

test('resolveEffectiveLiveTts resolves availability and fallbacks for selectable-TTS models', () => {
  // Null capabilities
  assert.deepEqual(
    resolveEffectiveLiveTts('gemini-3.8-tts', 'gemini-4-hydrogen', null),
    {
      effectiveTts: 'gemini-3.8-tts',
      isCoupledNative: false,
      isSavedTtsUnavailable: false,
      availableMap: null,
    }
  );
  assert.deepEqual(
    resolveEffectiveLiveTts('soniox-tts-rt-v2', 'soniox-direct', null),
    {
      effectiveTts: 'soniox-tts-rt-v2',
      isCoupledNative: false,
      isSavedTtsUnavailable: false,
      availableMap: null,
    }
  );

  // Both providers available
  const allCaps = makeCapabilities({
    soniox: true,
    gemini: true,
    anthropic: true,
  });
  const resBoth = resolveEffectiveLiveTts(
    'gemini-3.8-tts',
    'soniox-direct',
    allCaps
  );
  assert.equal(resBoth.effectiveTts, 'gemini-3.8-tts');
  assert.equal(resBoth.isCoupledNative, false);
  assert.equal(resBoth.isSavedTtsUnavailable, false);
  assert.equal(resBoth.availableMap?.get('gemini-3.8-tts'), true);
  assert.equal(resBoth.availableMap?.get('soniox-tts-rt-v2'), true);

  // Gemini missing -> falls back from gemini-3.8-tts to soniox-tts-rt-v2
  const noGemini = makeCapabilities({
    soniox: true,
    gemini: false,
    anthropic: true,
  });
  const resFallbackSoniox = resolveEffectiveLiveTts(
    'gemini-3.8-tts',
    'claude-haiku-5-5',
    noGemini
  );
  assert.equal(resFallbackSoniox.effectiveTts, 'soniox-tts-rt-v2');
  assert.equal(resFallbackSoniox.isCoupledNative, false);
  assert.equal(resFallbackSoniox.isSavedTtsUnavailable, true);

  // Soniox missing -> falls back from soniox-tts-rt-v2 to gemini-3.8-tts
  const noSoniox = makeCapabilities({
    soniox: false,
    gemini: true,
    anthropic: false,
  });
  const resFallbackGemini = resolveEffectiveLiveTts(
    'soniox-tts-rt-v2',
    'gemini-4-hydrogen',
    noSoniox
  );
  assert.equal(resFallbackGemini.effectiveTts, 'gemini-3.8-tts');
  assert.equal(resFallbackGemini.isCoupledNative, false);
  assert.equal(resFallbackGemini.isSavedTtsUnavailable, true);

  // Both missing -> retains savedTts with isSavedTtsUnavailable: true
  const none = makeCapabilities({
    soniox: false,
    gemini: false,
    anthropic: false,
  });
  const resNone = resolveEffectiveLiveTts(
    'soniox-tts-rt-v2',
    'gemini-4-hydrogen',
    none
  );
  assert.equal(resNone.effectiveTts, 'soniox-tts-rt-v2');
  assert.equal(resNone.isCoupledNative, false);
  assert.equal(resNone.isSavedTtsUnavailable, true);
});


test('resolveEffectiveLiveStt selects only for STT-based models, preserves saved choice, falls back when key missing, and forces Soniox in Gathering', () => {
  const all = makeCapabilities({ soniox: true, gemini: true, anthropic: true });
  assert.equal(
    resolveEffectiveLiveStt('gemini-transcribe-live-1', 'gemini-4-hydrogen', all)
      .effectiveStt,
    'gemini-transcribe-live-1'
  );
  assert.equal(
    resolveEffectiveLiveStt('gemini-transcribe-live-1', 'gemini-live-1', all)
      .effectiveStt,
    'gemini-transcribe-live-1'
  );
  // Coupled model reports built-in/coupled STT.
  const coupled = resolveEffectiveLiveStt(
    'gemini-transcribe-live-1',
    'soniox_gemini_polish',
    all
  );
  assert.equal(coupled.isCoupledNative, true);
  assert.equal(coupled.effectiveStt, 'gemini-transcribe-live-1');

  // Gathering forces Soniox without changing saved preference.
  const forced = resolveEffectiveLiveStt(
    'gemini-transcribe-live-1',
    'gemini-4-hydrogen',
    all,
    { gatheringMode: true }
  );
  assert.equal(forced.effectiveStt, 'soniox-stt-rt-v6');
  assert.equal(forced.isGatheringForced, true);

  // Gemini STT unavailable -> falls back to Soniox.
  const geminiOnly = makeCapabilities({ soniox: true, gemini: false, anthropic: false });
  assert.equal(
    resolveEffectiveLiveStt('gemini-transcribe-live-1', 'gemini-4-hydrogen', geminiOnly)
      .effectiveStt,
    'soniox-stt-rt-v6'
  );
  // Soniox unavailable -> falls back to Gemini STT when saved Soniox.
  const sonioxMissing = makeCapabilities({ soniox: false, gemini: true, anthropic: false });
  const fallback = resolveEffectiveLiveStt(
    'soniox-stt-rt-v6',
    'gemini-4-hydrogen',
    sonioxMissing
  );
  assert.equal(fallback.effectiveStt, 'gemini-transcribe-live-1');
  assert.equal(fallback.isSavedSttUnavailable, true);

  // Null capabilities keeps saved choice.
  assert.equal(
    resolveEffectiveLiveStt('gemini-transcribe-live-1', 'gemini-4-hydrogen', null)
      .effectiveStt,
    'gemini-transcribe-live-1'
  );
});
