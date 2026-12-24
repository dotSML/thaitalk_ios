import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  LiveModelId,
  LivePresetId,
  LiveSttBackend,
  LiveTtsBackend,
} from '../types/translator.ts';
import {
  buildLiveSessionModelName,
  DEFAULT_LIVE_MODEL,
  DEFAULT_LIVE_TTS,
  detectMatchingLivePreset,
  getLiveModelSpec,
  getLivePresetSpec,
  getLiveTtsSpec,
  isLiveLlmModelId,
  isLiveModelId,
  isLiveTtsBackend,
  LIVE_LLM_MODELS,
  LIVE_MODEL_MAP,
  LIVE_MODELS,
  LIVE_PRESET_MAP,
  LIVE_PRESETS,
  LIVE_TTS_MAP,
  LIVE_TTS_OPTIONS,
  parseLiveModel,
  parseLiveTts,
  resolveLoadShedLiveConfig,
} from './liveModels.ts';

test('LIVE_MODELS catalog contains the zero-drift engines + legacy compatibility models in exact order', () => {
  assert.equal(DEFAULT_LIVE_MODEL, 'soniox_gemini_polish');
  assert.deepEqual(
    LIVE_MODELS.map((m) => m.id),
    [
      'soniox_sts_v6',
      'soniox_gemini_polish',
      'gemini_live_translate',
      'apple_offline',
      'soniox-direct',
      'gemini-live-1',
      'gemini-live-1-full',
      'gemini-live-duplex-1',
      'gemini-4-helium',
      'gemini-4-neon',
      'claude-haiku-5-5',
      'gpt-6-luna-fast',
    ]
  );
  assert.deepEqual(
    LIVE_LLM_MODELS.map((m) => m.id),
    ['gemini-4-helium', 'gemini-4-neon', 'claude-haiku-5-5', 'gpt-6-luna-fast']
  );
  assert.equal(LIVE_MODEL_MAP.size, LIVE_MODELS.length);

  for (const spec of LIVE_MODELS) {
    assert.equal(LIVE_MODEL_MAP.get(spec.id), spec);
    assert.ok(spec.apiModelId.length > 0);
    assert.ok(spec.providerLabel.length > 0);
    assert.ok(spec.shortLabel.length > 0);
    assert.ok(spec.fullLabel.length > 0);
    assert.ok(spec.openTimeoutMs > 0);
    assert.ok(spec.firstChunkTimeoutMs > 0);
    assert.ok(spec.chunkStallTimeoutMs > 0);
    if (spec.pipeline === 'soniox-direct' || spec.pipeline === 'soniox-gemini-polish') {
      assert.ok(spec.requiredProviders.includes('soniox'));
    }
  }

  const stsV6 = getLiveModelSpec('soniox_sts_v6');
  assert.equal(stsV6.apiModelId, 'stt-rt-v6');
  assert.equal(stsV6.pipeline, 'soniox-direct');
  assert.equal(stsV6.provider, 'soniox');
  const polish = getLiveModelSpec('soniox_gemini_polish');
  assert.equal(polish.pipeline, 'soniox-gemini-polish');
  assert.equal(polish.geminiThinkingLevel, 'minimal');
  const liveTranslate = getLiveModelSpec('gemini_live_translate');
  assert.equal(liveTranslate.apiModelId, 'gemini-3.5-live-translate-preview');
  assert.equal(liveTranslate.pipeline, 'gemini-live-translate');
  assert.deepEqual(liveTranslate.requiredProviders, ['gemini']);
  const apple = getLiveModelSpec('apple_offline');
  assert.equal(apple.provider, 'apple');
  assert.equal(apple.pipeline, 'apple-offline');
  assert.deepEqual(apple.requiredProviders, []);

  const sonioxDirect = getLiveModelSpec('soniox-direct');
  assert.equal(sonioxDirect.apiModelId, 'stt-rt-v6');
  assert.equal(sonioxDirect.provider, 'soniox');
  assert.equal(sonioxDirect.providerLabel, 'Soniox');
  assert.equal(sonioxDirect.shortLabel, 'Direct');
  assert.equal(sonioxDirect.fullLabel, 'Soniox Direct');
  assert.equal(sonioxDirect.tier, 'fastest');
  assert.equal(sonioxDirect.pipeline, 'soniox-direct');
  assert.equal(sonioxDirect.supportsTtsSelection, true);
  assert.equal(sonioxDirect.supportsGathering, false);
  assert.equal(sonioxDirect.supportsToneAndMemory, false);
  assert.deepEqual(sonioxDirect.requiredProviders, ['soniox']);
  assert.equal(sonioxDirect.fallbackModelId, 'gemini-4-helium');
  assert.equal(sonioxDirect.fallbackProvider, 'gemini');

  const geminiLive = getLiveModelSpec('gemini-live-1');
  assert.equal(geminiLive.apiModelId, 'gemini-live-1');
  assert.equal(geminiLive.provider, 'gemini');
  assert.equal(geminiLive.providerLabel, 'Gemini');
  assert.equal(geminiLive.shortLabel, 'Live 1');
  assert.equal(geminiLive.fullLabel, 'Gemini Live 1');
  assert.equal(geminiLive.tier, 'balanced');
  assert.equal(geminiLive.pipeline, 'gemini-live-native');
  assert.equal(geminiLive.supportsTtsSelection, false);
  assert.equal(geminiLive.supportsSttSelection, true);
  assert.equal(geminiLive.supportsGathering, false);
  assert.equal(geminiLive.supportsToneAndMemory, true);
  assert.deepEqual(geminiLive.requiredProviders, ['gemini']);
  assert.equal(geminiLive.fallbackModelId, 'gemini-4-live');
  assert.equal(geminiLive.fallbackProvider, 'gemini');

  const geminiLiveFull = getLiveModelSpec('gemini-live-1-full');
  assert.equal(geminiLiveFull.apiModelId, 'gemini-live-1');
  assert.equal(geminiLiveFull.pipeline, 'gemini-live-native-full');
  assert.equal(geminiLiveFull.shortLabel, 'Live 1 Full');
  assert.equal(geminiLiveFull.supportsGathering, false);
  assert.equal(geminiLiveFull.supportsSttSelection, false);
  assert.equal(geminiLiveFull.supportsTtsSelection, false);
  assert.equal(geminiLiveFull.experimental, undefined);
  assert.deepEqual(geminiLiveFull.requiredProviders, ['gemini']);

  const duplex = getLiveModelSpec('gemini-live-duplex-1');
  assert.equal(duplex.apiModelId, 'gemini-live-duplex-1');
  assert.equal(duplex.pipeline, 'gemini-live-duplex');
  assert.equal(duplex.supportsGathering, false);
  assert.equal(duplex.supportsSttSelection, false);
  assert.equal(duplex.supportsTtsSelection, false);
  assert.equal(duplex.experimental, true);
  assert.deepEqual(duplex.requiredProviders, ['gemini']);

  const helium = getLiveModelSpec('gemini-4-helium');
  assert.equal(helium.apiModelId, 'gemini-4-helium');
  assert.equal(helium.provider, 'gemini');
  assert.equal(helium.providerLabel, 'Gemini 4');
  assert.equal(helium.shortLabel, 'Helium');
  assert.equal(helium.fullLabel, 'Gemini 4 Helium');
  assert.equal(helium.tier, 'balanced');
  assert.equal(helium.pipeline, 'llm-tts');
  assert.equal(helium.supportsTtsSelection, true);
  assert.equal(helium.supportsGathering, true);
  assert.equal(helium.supportsToneAndMemory, true);
  assert.deepEqual(helium.requiredProviders, ['gemini']);
  assert.equal(helium.geminiThinkingLevel, 'low');
  assert.equal(helium.anthropicThinkingMode, undefined);
  assert.equal(helium.openTimeoutMs, 9500);
  assert.equal(helium.firstChunkTimeoutMs, 10000);
  assert.equal(helium.chunkStallTimeoutMs, 7500);
  assert.equal(helium.fallbackModelId, 'gemini-3.5-flash-lite');
  assert.equal(helium.fallbackProvider, 'gemini');
  assert.equal(helium.fallbackThinkingLevel, 'minimal');
  assert.equal(helium.fallbackOpenTimeoutMs, 8500);
  assert.equal(helium.fallbackFirstChunkTimeoutMs, 9000);

  const neon = getLiveModelSpec('gemini-4-neon');
  assert.equal(neon.apiModelId, 'gemini-4-neon');
  assert.equal(neon.provider, 'gemini');
  assert.equal(neon.providerLabel, 'Gemini 4');
  assert.equal(neon.shortLabel, 'Neon');
  assert.equal(neon.fullLabel, 'Gemini 4 Neon');
  assert.equal(neon.tier, 'quality');
  assert.equal(neon.pipeline, 'llm-tts');
  assert.equal(neon.supportsTtsSelection, true);
  assert.equal(neon.supportsGathering, true);
  assert.equal(neon.supportsToneAndMemory, true);
  assert.deepEqual(neon.requiredProviders, ['gemini']);
  assert.equal(neon.geminiThinkingLevel, 'low');
  assert.equal(neon.anthropicThinkingMode, undefined);
  assert.equal(neon.openTimeoutMs, 11500);
  assert.equal(neon.firstChunkTimeoutMs, 13500);
  assert.equal(neon.chunkStallTimeoutMs, 8000);
  assert.equal(neon.fallbackModelId, 'gemini-4-helium');
  assert.equal(neon.fallbackProvider, 'gemini');
  assert.equal(neon.fallbackThinkingLevel, 'low');
  assert.equal(neon.fallbackOpenTimeoutMs, 9500);
  assert.equal(neon.fallbackFirstChunkTimeoutMs, 10000);

  const haiku = getLiveModelSpec('claude-haiku-5-5');
  assert.equal(haiku.apiModelId, 'claude-haiku-5-5');
  assert.equal(haiku.provider, 'anthropic');
  assert.equal(haiku.providerLabel, 'Claude');
  assert.equal(haiku.shortLabel, 'Haiku 5.5');
  assert.equal(haiku.fullLabel, 'Claude Haiku 5.5');
  assert.equal(haiku.tier, 'fast');
  assert.equal(haiku.pipeline, 'llm-tts');
  assert.equal(haiku.supportsTtsSelection, true);
  assert.equal(haiku.supportsGathering, true);
  assert.equal(haiku.supportsToneAndMemory, true);
  assert.deepEqual(haiku.requiredProviders, ['anthropic']);
  assert.equal(haiku.geminiThinkingLevel, undefined);
  assert.equal(haiku.anthropicThinkingMode, 'disabled');
  assert.equal(haiku.maxOutputTokens, 1024);
  assert.equal(haiku.openTimeoutMs, 9500);
  assert.equal(haiku.firstChunkTimeoutMs, 10000);
  assert.equal(haiku.chunkStallTimeoutMs, 7500);
  assert.equal(haiku.fallbackModelId, 'gemini-4-helium');
  assert.equal(haiku.fallbackProvider, 'gemini');
  assert.equal(haiku.fallbackThinkingLevel, 'low');
  assert.equal(haiku.fallbackOpenTimeoutMs, 9500);
  assert.equal(haiku.fallbackFirstChunkTimeoutMs, 10000);

  const luna = getLiveModelSpec('gpt-6-luna-fast');
  assert.equal(luna.apiModelId, 'openai/gpt-6-luna');
  assert.equal(luna.provider, 'openrouter');
  assert.equal(luna.providerLabel, 'OpenRouter');
  assert.equal(luna.shortLabel, 'Luna Fast');
  assert.equal(luna.fullLabel, 'GPT 6 Luna Fast');
  assert.equal(luna.tier, 'fast');
  assert.equal(luna.pipeline, 'llm-tts');
  assert.equal(luna.supportsTtsSelection, true);
  assert.equal(luna.supportsGathering, true);
  assert.equal(luna.supportsToneAndMemory, true);
  assert.deepEqual(luna.requiredProviders, ['openrouter']);
  assert.equal(luna.geminiThinkingLevel, undefined);
  assert.equal(luna.anthropicThinkingMode, undefined);
  assert.equal(luna.openrouterServiceTier, 'priority');
  assert.equal(luna.maxOutputTokens, 1024);
  assert.equal(luna.openTimeoutMs, 9500);
  assert.equal(luna.firstChunkTimeoutMs, 10000);
  assert.equal(luna.chunkStallTimeoutMs, 7500);
  assert.equal(luna.fallbackModelId, 'gemini-4-helium');
  assert.equal(luna.fallbackProvider, 'gemini');
  assert.equal(luna.fallbackThinkingLevel, 'low');
  assert.equal(luna.fallbackOpenTimeoutMs, 9500);
  assert.equal(luna.fallbackFirstChunkTimeoutMs, 10000);
});

test('isLiveModelId and isLiveLlmModelId strictly validate exact canonical IDs', () => {
  assert.equal(isLiveModelId('soniox_sts_v6'), true);
  assert.equal(isLiveModelId('soniox_gemini_polish'), true);
  assert.equal(isLiveModelId('gemini_live_translate'), true);
  assert.equal(isLiveModelId('apple_offline'), true);
  assert.equal(isLiveModelId('soniox-direct'), true);
  assert.equal(isLiveModelId('gemini-live-1'), true);
  assert.equal(isLiveModelId('gemini-live-1-full'), true);
  assert.equal(isLiveModelId('gemini-live-duplex-1'), true);
  assert.equal(isLiveModelId('gemini-4-live'), false);
  assert.equal(isLiveModelId('gemini-4-helium'), true);
  assert.equal(isLiveModelId('gemini-4-neon'), true);
  assert.equal(isLiveModelId('claude-haiku-5-5'), true);
  assert.equal(isLiveModelId('gpt-6-luna-fast'), true);

  assert.equal(isLiveLlmModelId('soniox-direct'), false);
  assert.equal(isLiveLlmModelId('gemini-4-live'), false);
  assert.equal(isLiveLlmModelId('gemini-4-helium'), true);
  assert.equal(isLiveLlmModelId('gemini-4-neon'), true);
  assert.equal(isLiveLlmModelId('claude-haiku-5-5'), true);
  assert.equal(isLiveLlmModelId('gpt-6-luna-fast'), true);

  // Case/whitespace variants and friendly aliases are not raw canonical IDs
  for (const invalid of [
    'SONIOX-DIRECT',
    'GEMINI-4-HELIUM',
    ' gemini-4-neon ',
    'fast',
    'regular',
    'helium',
    'neon',
    'haiku',
    'claude',
    'luna',
    'luna-fast',
    'openrouter',
    'gemini-4-carbon',
    'gemini-4-argon',
    'gemini-3.5-flash-lite',
    '',
    null,
    undefined,
    42,
    {},
  ]) {
    assert.equal(isLiveModelId(invalid), false);
    assert.equal(isLiveLlmModelId(invalid), false);
  }
});

test('parseLiveModel trims, lowercases, resolves canonical IDs and aliases, and falls back to DEFAULT_LIVE_MODEL', () => {
  // Canonical IDs
  assert.equal(parseLiveModel('soniox_sts_v6'), 'soniox_sts_v6');
  assert.equal(parseLiveModel('soniox_gemini_polish'), 'soniox_gemini_polish');
  assert.equal(parseLiveModel('gemini_live_translate'), 'gemini_live_translate');
  assert.equal(parseLiveModel('apple_offline'), 'apple_offline');
  assert.equal(parseLiveModel('soniox-direct'), 'soniox-direct');
  assert.equal(parseLiveModel('gemini-live-1'), 'gemini-live-1');
  assert.equal(parseLiveModel('gemini-live-1-full'), 'gemini-live-1-full');
  assert.equal(parseLiveModel('live1-full'), 'gemini-live-1-full');
  assert.equal(parseLiveModel('gemini-live-duplex-1'), 'gemini-live-duplex-1');
  assert.equal(parseLiveModel('gemini-4-live'), 'gemini-live-1');
  assert.equal(parseLiveModel('gemini-4-helium'), 'gemini-4-helium');
  assert.equal(parseLiveModel('gemini-4-neon'), 'gemini-4-neon');
  assert.equal(parseLiveModel('claude-haiku-5-5'), 'claude-haiku-5-5');
  assert.equal(parseLiveModel('gpt-6-luna-fast'), 'gpt-6-luna-fast');

  // Case/whitespace normalization
  assert.equal(parseLiveModel('  SONIOX-DIRECT  '), 'soniox-direct');
  assert.equal(parseLiveModel('\tGemini-4-Live\n'), 'gemini-live-1');
  assert.equal(parseLiveModel('  GEMINI-4-HELIUM  '), 'gemini-4-helium');
  assert.equal(parseLiveModel('\tGemini-4-Neon\n'), 'gemini-4-neon');
  assert.equal(parseLiveModel(' Claude-Haiku-5-5 '), 'claude-haiku-5-5');
  assert.equal(parseLiveModel(' GPT-6-Luna-Fast '), 'gpt-6-luna-fast');

  // Aliases
  assert.equal(parseLiveModel('default'), 'soniox_gemini_polish');
  assert.equal(parseLiveModel('polish'), 'soniox_gemini_polish');
  assert.equal(parseLiveModel('fast'), 'soniox_sts_v6');
  assert.equal(parseLiveModel('soniox'), 'soniox_sts_v6');
  assert.equal(parseLiveModel('soniox-fast'), 'soniox_sts_v6');
  assert.equal(parseLiveModel('  SONIOX-FAST '), 'soniox_sts_v6');
  assert.equal(parseLiveModel('regular'), 'gemini_live_translate');
  assert.equal(parseLiveModel('gemini-live'), 'gemini_live_translate');
  assert.equal(parseLiveModel('gemini-live-native'), 'gemini-live-1');
  assert.equal(parseLiveModel('gemini-live-duplex'), 'gemini-live-duplex-1');
  assert.equal(parseLiveModel('duplex'), 'gemini-live-duplex-1');
  assert.equal(parseLiveModel('  Regular '), 'gemini_live_translate');
  assert.equal(parseLiveModel('helium'), 'gemini-4-helium');
  assert.equal(parseLiveModel('neon'), 'gemini-4-neon');
  assert.equal(parseLiveModel('haiku'), 'claude-haiku-5-5');
  assert.equal(parseLiveModel('claude'), 'claude-haiku-5-5');
  assert.equal(parseLiveModel('  CLAUDE '), 'claude-haiku-5-5');
  assert.equal(parseLiveModel('luna'), 'gpt-6-luna-fast');
  assert.equal(parseLiveModel('luna-fast'), 'gpt-6-luna-fast');
  assert.equal(parseLiveModel('gpt-6-luna'), 'gpt-6-luna-fast');
  assert.equal(parseLiveModel('openrouter'), 'gpt-6-luna-fast');
  assert.equal(parseLiveModel('openai/gpt-6-luna'), 'gpt-6-luna-fast');

  // Excluded/retired/unknown/non-string inputs fall back to DEFAULT_LIVE_MODEL
  for (const invalid of [
    'gemini-4-carbon',
    'gemini-4-argon',
    'unknown-model',
    '',
    '   ',
    null,
    undefined,
    123,
    true,
    { id: 'gemini-4-neon' },
  ]) {
    assert.equal(parseLiveModel(invalid), DEFAULT_LIVE_MODEL);
  }
});

test('getLiveModelSpec returns matching spec and safely defaults on unknown runtime values', () => {
  for (const spec of LIVE_MODELS) {
    assert.equal(getLiveModelSpec(spec.id), spec);
  }
  const unknownId = 'gemini-4-argon' as LiveModelId;
  assert.equal(getLiveModelSpec(unknownId).id, DEFAULT_LIVE_MODEL);
});

test('buildLiveSessionModelName encodes per-pipeline names in voice and textOnly modes, using the soniox-stt-rt-v6+ prefix for STT-backed models', () => {
  // soniox-direct
  assert.equal(
    buildLiveSessionModelName('soniox-direct', true),
    'soniox-stt-rt-v6+soniox-direct-text'
  );
  assert.equal(
    buildLiveSessionModelName('soniox-direct', true, 'soniox-tts-rt-v2'),
    'soniox-stt-rt-v6+soniox-direct-text'
  );
  assert.equal(
    buildLiveSessionModelName('soniox-direct', false, 'soniox-tts-rt-v2'),
    'soniox-stt-rt-v6+soniox-direct+soniox-tts-rt-v2'
  );
  assert.equal(
    buildLiveSessionModelName('soniox-direct', false, 'gemini-3.8-tts'),
    'soniox-stt-rt-v6+soniox-direct+gemini-3.8-tts'
  );
  assert.equal(
    buildLiveSessionModelName('soniox-direct', false),
    'soniox-stt-rt-v6+soniox-direct+soniox-tts-rt-v2'
  );

  // new zero-drift engines
  assert.equal(
    buildLiveSessionModelName('soniox_sts_v6', false, 'soniox-tts-rt-v2'),
    'soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2'
  );
  assert.equal(
    buildLiveSessionModelName('soniox_gemini_polish', false, 'soniox-tts-rt-v2'),
    'soniox-stt-rt-v6+soniox_gemini_polish+soniox-tts-rt-v2'
  );
  assert.equal(
    buildLiveSessionModelName('gemini_live_translate', false),
    'gemini-live-translate'
  );
  assert.equal(buildLiveSessionModelName('apple_offline', false), 'apple_offline');

  // gemini-live-1 (native voice; textOnly uses helium text)
  assert.equal(
    buildLiveSessionModelName('gemini-live-1', false),
    'soniox-stt-rt-v6+gemini-live-1'
  );
  assert.equal(
    buildLiveSessionModelName('gemini-live-1', false, 'soniox-tts-rt-v2'),
    'soniox-stt-rt-v6+gemini-live-1'
  );
  assert.equal(
    buildLiveSessionModelName('gemini-live-1', false, 'soniox-tts-rt-v2', 'gemini-transcribe-live-1'),
    'gemini-transcribe-live-1+gemini-live-1'
  );
  assert.equal(
    buildLiveSessionModelName('gemini-4-live', false),
    'soniox-stt-rt-v6+gemini-live-1'
  );
  assert.equal(
    buildLiveSessionModelName('gemini-live-1', true),
    'soniox-stt-rt-v6+gemini-4-helium-text'
  );
  assert.equal(
    buildLiveSessionModelName('gemini-live-1', true, 'soniox-tts-rt-v2'),
    'soniox-stt-rt-v6+gemini-4-helium-text'
  );
  assert.equal(
    buildLiveSessionModelName('gemini-live-duplex-1', false),
    'gemini-live-duplex-1'
  );
  assert.equal(
    buildLiveSessionModelName('gemini-live-1-full', false),
    'gemini-live-1-full'
  );
  assert.equal(
    buildLiveSessionModelName('gemini-live-1-full', true),
    'gemini-live-1-full'
  );
  assert.equal(
    buildLiveSessionModelName('gemini-4-helium', false, 'gemini-3.8-tts', 'gemini-transcribe-live-1'),
    'gemini-transcribe-live-1+gemini-4-helium+gemini-3.8-tts'
  );

  // LLMs
  assert.equal(
    buildLiveSessionModelName('gemini-4-helium', false),
    'soniox-stt-rt-v6+gemini-4-helium+soniox-tts-rt-v2'
  );
  assert.equal(
    buildLiveSessionModelName('gemini-4-helium', true),
    'soniox-stt-rt-v6+gemini-4-helium-text'
  );
  assert.equal(
    buildLiveSessionModelName('gemini-4-neon', false),
    'soniox-stt-rt-v6+gemini-4-neon+soniox-tts-rt-v2'
  );
  assert.equal(
    buildLiveSessionModelName('gemini-4-neon', true),
    'soniox-stt-rt-v6+gemini-4-neon-text'
  );
  assert.equal(
    buildLiveSessionModelName('claude-haiku-5-5', false),
    'soniox-stt-rt-v6+claude-haiku-5-5+soniox-tts-rt-v2'
  );
  assert.equal(
    buildLiveSessionModelName('claude-haiku-5-5', false, 'soniox-tts-rt-v2'),
    'soniox-stt-rt-v6+claude-haiku-5-5+soniox-tts-rt-v2'
  );
  assert.equal(
    buildLiveSessionModelName('claude-haiku-5-5', true),
    'soniox-stt-rt-v6+claude-haiku-5-5-text'
  );
  assert.equal(
    buildLiveSessionModelName('claude-haiku-5-5', true, 'soniox-tts-rt-v2'),
    'soniox-stt-rt-v6+claude-haiku-5-5-text'
  );
  assert.equal(
    buildLiveSessionModelName('gpt-6-luna-fast', false),
    'soniox-stt-rt-v6+gpt-6-luna-fast+soniox-tts-rt-v2'
  );
  assert.equal(
    buildLiveSessionModelName('gpt-6-luna-fast', false, 'gemini-3.8-tts'),
    'soniox-stt-rt-v6+gpt-6-luna-fast+gemini-3.8-tts'
  );
  assert.equal(
    buildLiveSessionModelName('gpt-6-luna-fast', true),
    'soniox-stt-rt-v6+gpt-6-luna-fast-text'
  );

  for (const spec of LIVE_MODELS) {
    const voiceGemini = buildLiveSessionModelName(spec.id, false, 'gemini-3.8-tts');
    const voiceSoniox = buildLiveSessionModelName(spec.id, false, 'soniox-tts-rt-v2');
    const textModel = buildLiveSessionModelName(spec.id, true);
    if (spec.pipeline === 'gemini-live-translate') {
      assert.equal(voiceGemini, 'gemini-live-translate');
      assert.equal(voiceSoniox, 'gemini-live-translate');
      assert.equal(textModel, 'soniox-stt-rt-v6+gemini_live_translate-text');
    } else if (spec.pipeline === 'gemini-live-duplex') {
      assert.equal(voiceGemini, 'gemini-live-duplex-1');
      assert.equal(voiceSoniox, 'gemini-live-duplex-1');
      assert.equal(textModel, 'gemini-live-duplex-1');
    } else if (spec.pipeline === 'gemini-live-native-full') {
      assert.equal(voiceGemini, 'gemini-live-1-full');
      assert.equal(voiceSoniox, 'gemini-live-1-full');
      assert.equal(textModel, 'gemini-live-1-full');
    } else if (spec.pipeline === 'apple-offline') {
      assert.equal(textModel, 'apple_offline-text');
    } else {
      assert.equal(voiceGemini.startsWith('soniox-stt-rt-v6+'), true);
      assert.equal(voiceSoniox.startsWith('soniox-stt-rt-v6+'), true);
      assert.equal(textModel.startsWith('soniox-stt-rt-v6+'), true);
      assert.equal(textModel.endsWith('-text'), true);
    }
  }
});

test('LIVE_TTS_OPTIONS catalog, validation, aliases, and spec lookup behave consistently', () => {
  assert.equal(DEFAULT_LIVE_TTS, 'soniox-tts-rt-v2');
  assert.deepEqual(
    LIVE_TTS_OPTIONS.map((spec) => spec.id),
    ['gemini-3.8-tts', 'soniox-tts-rt-v2']
  );
  assert.equal(LIVE_TTS_MAP.size, LIVE_TTS_OPTIONS.length);

  for (const spec of LIVE_TTS_OPTIONS) {
    assert.equal(LIVE_TTS_MAP.get(spec.id), spec);
    assert.equal(getLiveTtsSpec(spec.id), spec);
  }

  assert.equal(isLiveTtsBackend('gemini-3.8-tts'), true);
  assert.equal(isLiveTtsBackend('soniox-tts-rt-v2'), true);
  assert.equal(isLiveTtsBackend('GEMINI-3.8-TTS'), false);
  assert.equal(isLiveTtsBackend('gemini'), false);
  assert.equal(isLiveTtsBackend('soniox'), false);
  assert.equal(isLiveTtsBackend('soniox-tts-rt-v1'), false);
  assert.equal(isLiveTtsBackend(null), false);

  assert.equal(parseLiveTts('gemini-3.8-tts'), 'gemini-3.8-tts');
  assert.equal(parseLiveTts('soniox-tts-rt-v2'), 'soniox-tts-rt-v2');
  assert.equal(parseLiveTts('gemini'), 'gemini-3.8-tts');
  assert.equal(parseLiveTts('gemini-3.8'), 'gemini-3.8-tts');
  assert.equal(parseLiveTts('gemini3.8'), 'gemini-3.8-tts');
  assert.equal(parseLiveTts('soniox'), 'soniox-tts-rt-v2');
  assert.equal(parseLiveTts('soniox-tts'), 'soniox-tts-rt-v2');
  assert.equal(parseLiveTts('  SONIOX-TTS  '), 'soniox-tts-rt-v2');
  assert.equal(parseLiveTts('unknown-tts'), DEFAULT_LIVE_TTS);
  assert.equal(parseLiveTts(null), DEFAULT_LIVE_TTS);

  const unknownTts = 'unknown-tts' as LiveTtsBackend;
  assert.equal(getLiveTtsSpec(unknownTts).id, DEFAULT_LIVE_TTS);
});

test('LIVE_PRESETS, getLivePresetSpec, and detectMatchingLivePreset map Fast / Regular / Pro / Custom accurately', () => {
  assert.deepEqual(
    LIVE_PRESETS.map((p) => p.id),
    ['fast', 'regular', 'pro']
  );
  assert.equal(LIVE_PRESET_MAP.size, 3);

  assert.deepEqual(getLivePresetSpec('fast'), {
    id: 'fast',
    liveModel: 'soniox_sts_v6',
    liveTts: 'soniox-tts-rt-v2',
  });
  assert.deepEqual(getLivePresetSpec('regular'), {
    id: 'regular',
    liveModel: 'gemini_live_translate',
  });
  assert.equal('liveTts' in getLivePresetSpec('regular'), false);
  assert.deepEqual(getLivePresetSpec('pro'), {
    id: 'pro',
    liveModel: 'soniox_gemini_polish',
    liveTts: 'soniox-tts-rt-v2',
  });

  const unknownPreset = 'custom' as LivePresetId;
  assert.equal(getLivePresetSpec(unknownPreset).id, 'pro');

  // Exact preset matches
  assert.equal(
    detectMatchingLivePreset('soniox_sts_v6', 'soniox-tts-rt-v2'),
    'fast'
  );
  assert.equal(
    detectMatchingLivePreset('gemini_live_translate', 'gemini-3.8-tts'),
    'regular'
  );
  assert.equal(
    detectMatchingLivePreset('gemini_live_translate', 'soniox-tts-rt-v2'),
    'regular'
  );
  assert.equal(
    detectMatchingLivePreset('soniox_gemini_polish', 'soniox-tts-rt-v2'),
    'pro'
  );

  // Custom combinations return null
  assert.equal(
    detectMatchingLivePreset('soniox-direct', 'soniox-tts-rt-v2'),
    null
  );
  assert.equal(
    detectMatchingLivePreset('soniox_sts_v6', 'gemini-3.8-tts'),
    null
  );
  assert.equal(
    detectMatchingLivePreset('gemini-4-helium', 'soniox-tts-rt-v2'),
    null
  );
  assert.equal(
    detectMatchingLivePreset('gemini-4-neon', 'gemini-3.8-tts'),
    null
  );
  assert.equal(
    detectMatchingLivePreset('gemini-4-neon', 'soniox-tts-rt-v2'),
    null
  );
  assert.equal(
    detectMatchingLivePreset('claude-haiku-5-5', 'gemini-3.8-tts'),
    null
  );
  assert.equal(
    detectMatchingLivePreset('claude-haiku-5-5', 'soniox-tts-rt-v2'),
    null
  );
});

test('resolveLoadShedLiveConfig steps Neon -> Helium minimal, Helium low -> minimal, and leaves fast/non-LLM models un-shed', () => {
  assert.deepEqual(
    resolveLoadShedLiveConfig(getLiveModelSpec('gemini-4-neon')),
    {
      modelId: 'gemini-4-helium',
      provider: 'gemini',
      thinkingLevel: 'minimal',
      isShed: true,
    }
  );
  assert.deepEqual(
    resolveLoadShedLiveConfig(getLiveModelSpec('gemini-4-helium')),
    {
      modelId: 'gemini-4-helium',
      provider: 'gemini',
      thinkingLevel: 'minimal',
      isShed: true,
    }
  );
  assert.deepEqual(
    resolveLoadShedLiveConfig(getLiveModelSpec('claude-haiku-5-5')),
    {
      modelId: 'claude-haiku-5-5',
      provider: 'anthropic',
      anthropicThinkingMode: 'disabled',
      isShed: false,
    }
  );
  assert.deepEqual(
    resolveLoadShedLiveConfig(getLiveModelSpec('gpt-6-luna-fast')),
    {
      modelId: 'openai/gpt-6-luna',
      provider: 'openrouter',
      isShed: false,
    }
  );
  assert.deepEqual(
    resolveLoadShedLiveConfig(getLiveModelSpec('soniox-direct')),
    {
      modelId: 'stt-rt-v6',
      provider: 'soniox',
      isShed: false,
    }
  );
  assert.deepEqual(
    resolveLoadShedLiveConfig(getLiveModelSpec('gemini-live-1')),
    {
      modelId: 'gemini-live-1',
      provider: 'gemini',
      isShed: false,
    }
  );
});

test('resolveLoadShedLiveConfig handles soniox_gemini_polish and all non-LLM specs', () => {
  assert.deepEqual(resolveLoadShedLiveConfig(getLiveModelSpec('soniox_gemini_polish')), {
    modelId: 'soniox_gemini_polish',
    provider: 'soniox',
    thinkingLevel: 'minimal',
    isShed: true,
  });

  for (const id of [
    'soniox_sts_v6',
    'soniox-direct',
    'gemini_live_translate',
    'apple_offline',
    'gemini-live-1',
    'gemini-live-1-full',
    'gemini-live-duplex-1',
  ] as const) {
    const spec = getLiveModelSpec(id);
    const result = resolveLoadShedLiveConfig(spec);
    assert.equal(result.modelId, spec.apiModelId, id);
    assert.equal(result.provider, spec.provider, id);
    assert.equal(result.isShed, false, id);
    assert.equal(result.thinkingLevel, spec.geminiThinkingLevel ? 'minimal' : undefined, id);
    assert.equal(
      result.anthropicThinkingMode,
      spec.anthropicThinkingMode ? 'disabled' : undefined,
      id
    );
  }
});

test('buildLiveSessionModelName handles runtime-invalid IDs, legacy aliases, and bad stt/tts backends', () => {
  const invalidId = 'not-a-real-model' as LiveModelId;
  assert.equal(
    buildLiveSessionModelName(
      invalidId,
      false,
      'gemini-3.8-tts',
      'gemini-transcribe-live-1'
    ),
    'soniox-stt-rt-v6+soniox_gemini_polish+gemini-3.8-tts'
  );
  assert.equal(
    buildLiveSessionModelName(invalidId, true),
    'soniox-stt-rt-v6+soniox_gemini_polish-text'
  );
  assert.equal(
    buildLiveSessionModelName(
      'gemini-4-live',
      false,
      'soniox-tts-rt-v2',
      'gemini-transcribe-live-1'
    ),
    'gemini-transcribe-live-1+gemini-live-1'
  );
  assert.equal(
    buildLiveSessionModelName(
      'gemini-4-live',
      true,
      'gemini-3.8-tts',
      'gemini-transcribe-live-1'
    ),
    'gemini-transcribe-live-1+gemini-4-helium-text'
  );
  assert.equal(
    buildLiveSessionModelName(
      'gemini-live-1',
      true,
      'gemini-3.8-tts',
      'gemini-transcribe-live-1'
    ),
    'gemini-transcribe-live-1+gemini-4-helium-text'
  );
  assert.equal(
    buildLiveSessionModelName(
      'soniox_gemini_polish',
      false,
      'unknown-tts' as LiveTtsBackend
    ),
    'soniox-stt-rt-v6+soniox_gemini_polish+soniox-tts-rt-v2'
  );
  assert.equal(
    buildLiveSessionModelName(
      'gemini-4-helium',
      false,
      'soniox-tts-rt-v2',
      'unknown-stt' as LiveSttBackend
    ),
    'soniox-stt-rt-v6+gemini-4-helium+soniox-tts-rt-v2'
  );
  assert.equal(
    buildLiveSessionModelName(
      'apple_offline',
      false,
      'unknown-tts' as LiveTtsBackend
    ),
    'apple_offline'
  );
  assert.equal(
    buildLiveSessionModelName(
      'apple_offline',
      true,
      'unknown-tts' as LiveTtsBackend
    ),
    'apple_offline-text'
  );
});
