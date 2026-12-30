import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CLIENT_SESSION_ONLY_KEYS,
  DEFAULT_CLIENT_DEV_CONFIG,
  DEFAULT_DEV_SETTINGS_STATE,
  DEFAULT_SERVER_DEV_CONFIG,
  DEV_SETTINGS_STORAGE_KEY,
  DEV_SETTING_SECTIONS,
  DEV_SETTING_SPECS,
  DEV_TTS_VOICE_OPTIONS,
  GEMINI_TTS_VOICES,
  SERVER_SESSION_ONLY_KEYS,
  SERVER_SLOT_ROTATE_KEYS,
  SERVER_STT_RECYCLE_KEYS,
  SONIOX_TTS_VOICES,
  countModifiedDevSettings,
  exportDevSettingsJson,
  getEffectiveClientDevConfig,
  getEffectiveServerDevOverrides,
  isDevTtsVoiceOption,
  isGeminiTtsVoice,
  isSonioxTtsVoice,
  loadDevSettings,
  parseImportedDevSettingsJson,
  resolveClientDevConfig,
  resolveServerDevConfig,
  sanitizeClientDevConfig,
  sanitizeDevSettingsState,
  sanitizeServerDevConfig,
  saveDevSettings,
  type DevSettingsState,
} from './devSettings.ts';

test('DEV_SETTING_SPECS matches every client and server config key with valid sections, bounds, and applyMode sets', () => {
  const clientKeys = Object.keys(DEFAULT_CLIENT_DEV_CONFIG);
  const serverKeys = Object.keys(DEFAULT_SERVER_DEV_CONFIG);
  assert.equal(clientKeys.length, 26);
  assert.equal(serverKeys.length, 47);

  // Client and server key namespaces must be disjoint (flat JSON import depends on this)
  const serverKeySet = new Set(serverKeys);
  for (const key of clientKeys) {
    assert.equal(serverKeySet.has(key), false, `Overlapping key: ${key}`);
  }

  const sectionById = new Map(DEV_SETTING_SECTIONS.map((s) => [s.id, s]));
  const seenClient = new Set<string>();
  const seenServer = new Set<string>();

  for (const spec of DEV_SETTING_SPECS) {
    const section = sectionById.get(spec.section);
    assert.ok(section, `Unknown section ${spec.section} for ${spec.key}`);
    assert.equal(section.scope, spec.scope);
    assert.ok(spec.label.length > 0);
    assert.ok(spec.constantName.length > 0);
    assert.ok(spec.description.length > 0);

    if (spec.scope === 'client') {
      assert.equal(seenClient.has(spec.key), false, `Duplicate client spec ${spec.key}`);
      seenClient.add(spec.key);
      assert.equal(spec.defaultValue, DEFAULT_CLIENT_DEV_CONFIG[spec.key]);
    } else {
      assert.equal(seenServer.has(spec.key), false, `Duplicate server spec ${spec.key}`);
      seenServer.add(spec.key);
      assert.equal(spec.defaultValue, DEFAULT_SERVER_DEV_CONFIG[spec.key]);
    }

    if (spec.control === 'number' || spec.control === 'nullable-number') {
      assert.equal(typeof spec.min, 'number', `Missing min on ${spec.key}`);
      assert.equal(typeof spec.max, 'number', `Missing max on ${spec.key}`);
      assert.equal(typeof spec.step, 'number', `Missing step on ${spec.key}`);
      assert.ok((spec.min ?? 0) <= (spec.max ?? 0));
      assert.ok((spec.step ?? 0) > 0);
      if (typeof spec.defaultValue === 'number') {
        assert.ok(spec.defaultValue >= (spec.min ?? -Infinity));
        assert.ok(spec.defaultValue <= (spec.max ?? Infinity));
      }
    } else if (spec.control === 'select') {
      assert.ok(spec.options && spec.options.length > 0, `Missing options on ${spec.key}`);
      assert.ok(
        spec.options.some((opt) => opt.value === spec.defaultValue),
        `Default ${String(spec.defaultValue)} missing from options on ${spec.key}`
      );
    }
  }

  assert.equal(seenClient.size, clientKeys.length);
  assert.equal(seenServer.size, serverKeys.length);
  assert.equal(
    DEFAULT_SERVER_DEV_CONFIG.bargeInEnabled,
    false,
    'bargeInEnabled must default to false so overlapping speech queues behind active playback'
  );

  // Voice allowlists
  assert.equal(GEMINI_TTS_VOICES.length, 12);
  assert.equal(SONIOX_TTS_VOICES.length, 4);
  assert.equal(DEV_TTS_VOICE_OPTIONS.length, 17);
  assert.equal(isGeminiTtsVoice('Kore'), true);
  assert.equal(isGeminiTtsVoice('Emma'), false);
  assert.equal(isSonioxTtsVoice('Emma'), true);
  assert.equal(isSonioxTtsVoice('Kore'), false);
  assert.equal(isDevTtsVoiceOption('auto'), true);
  assert.equal(isDevTtsVoiceOption('Puck'), true);
  assert.equal(isDevTtsVoiceOption('Grace'), true);
  assert.equal(isDevTtsVoiceOption('InvalidVoice'), false);

  // Apply-mode key sets match spec metadata
  assert.deepEqual(
    [...SERVER_STT_RECYCLE_KEYS].sort(),
    ['languageHintsStrict', 'maxEndpointDelayMs']
  );
  assert.deepEqual(
    [...SERVER_SLOT_ROTATE_KEYS].sort(),
    ['ttsVoiceEnToTh', 'ttsVoiceThToPartner']
  );
  assert.deepEqual(
    [...SERVER_SESSION_ONLY_KEYS].sort(),
    ['geminiLiveTranslateModel', 'maxClonedSpeakers', 'sonioxRegion']
  );
  assert.deepEqual(
    [...CLIENT_SESSION_ONLY_KEYS].sort(),
    [
      'autoGainControl',
      'captureNodeMode',
      'captureSampleRate',
      'echoCancellation',
      'noiseSuppression',
    ]
  );

  for (const spec of DEV_SETTING_SPECS) {
    if (spec.scope === 'client') {
      assert.equal(
        CLIENT_SESSION_ONLY_KEYS.has(spec.key),
        spec.applyMode === 'next-start'
      );
    } else {
      assert.equal(
        SERVER_SESSION_ONLY_KEYS.has(spec.key),
        spec.applyMode === 'next-start'
      );
      assert.equal(
        SERVER_STT_RECYCLE_KEYS.has(spec.key),
        spec.applyMode === 'stt-recycle'
      );
    }
  }
});

test('sanitizeClientDevConfig drops unknown keys/non-plain objects, clamps bounds, rounds ints, and enforces echo decay invariant', () => {
  assert.deepEqual(sanitizeClientDevConfig(null), {});
  assert.deepEqual(sanitizeClientDevConfig([]), {});
  assert.deepEqual(sanitizeClientDevConfig(new Date()), {});
  assert.deepEqual(sanitizeClientDevConfig('bad'), {});

  const sanitized = sanitizeClientDevConfig({
    echoCancellation: false,
    noiseSuppression: 'yes', // wrong type -> dropped
    highPassCutoffHz: 999.4, // clamped to 250 int
    captureSampleRate: 8000,
    captureNodeMode: 'worklet',
    whisperSafeMode: 'bogus', // invalid enum -> dropped
    speechGateIdleRmsMin: 0.00001, // clamped to 0.0003
    speechGateIdleFloorMult: Number.NaN, // non-finite -> dropped
    speechGateHangoverMs: 1234.6, // rounded to 1235
    echoDecayMinMs: 1100,
    echoDecayMaxMs: 500, // raised to >= echoDecayMinMs (1100)
    outputBusGain: 1.2500000000000002,
    unknownKey: 42,
  });

  assert.deepEqual(sanitized, {
    echoCancellation: false,
    highPassCutoffHz: 250,
    captureSampleRate: 8000,
    captureNodeMode: 'worklet',
    speechGateIdleRmsMin: 0.0003,
    speechGateHangoverMs: 1235,
    echoDecayMinMs: 1100,
    echoDecayMaxMs: 1100,
    outputBusGain: 1.25,
  });

  // Rejects invalid sample rates and stringified numbers
  assert.deepEqual(
    sanitizeClientDevConfig({
      captureSampleRate: 44100,
      highPassCutoffHz: '65',
    }),
    {}
  );

  // stripDefaults removes values equal to default
  assert.deepEqual(
    sanitizeClientDevConfig(
      {
        echoCancellation: true,
        highPassCutoffHz: 65,
        outputBusGain: 1.5,
      },
      { stripDefaults: true }
    ),
    { outputBusGain: 1.5 }
  );
});

test('sanitizeServerDevConfig validates allowlists, clamps hard caps, supports nullable geminiTemperature, and enforces invariants', () => {
  assert.deepEqual(sanitizeServerDevConfig(null), {});
  assert.deepEqual(sanitizeServerDevConfig(['bad']), {});
  assert.deepEqual(sanitizeServerDevConfig(new Map()), {});

  const sanitized = sanitizeServerDevConfig({
    maxEndpointDelayMs: 99999, // clamped to 3000
    sonioxRegion: 'eu',
    languageHintsStrict: 'on',
    coalesceMaxMerges: 2.6, // rounded to 3
    asrStallTimeoutMs: 100, // floored at 5000
    geminiThinkingLevel: 'xhigh', // disallowed -> dropped
    anthropicThinkingMode: 'adaptive_low',
    geminiTemperature: 0.35,
    maxContextTurns: -5, // clamped to 0
    rtfShedThreshold: 99, // clamped to 5.0
    fastTrailingSettleMs: 1200,
    fastMaxSettleMs: 400, // raised to 1200
    streamingTtsMinBreakChars: 80,
    streamingTtsThaiMaxChars: 30, // raised to 80
    ttsVoiceEnToTh: 'Kore',
    ttsVoiceThToPartner: 'MaliciousVoice', // rejected
    maxClonedSpeakers: 25, // hard-capped at 6
    emitTurnTelemetry: true,
    sonioxWsUrl: 'wss://evil.example', // unknown -> dropped
  });

  assert.deepEqual(sanitized, {
    maxEndpointDelayMs: 3000,
    sonioxRegion: 'eu',
    languageHintsStrict: 'on',
    coalesceMaxMerges: 3,
    asrStallTimeoutMs: 5000,
    anthropicThinkingMode: 'adaptive_low',
    geminiTemperature: 0.35,
    maxContextTurns: 0,
    rtfShedThreshold: 5,
    fastTrailingSettleMs: 1200,
    fastMaxSettleMs: 1200,
    streamingTtsMinBreakChars: 80,
    streamingTtsThaiMaxChars: 80,
    ttsVoiceEnToTh: 'Kore',
    maxClonedSpeakers: 6,
    emitTurnTelemetry: true,
  });

  // Explicit null geminiTemperature is valid and stripped only when stripDefaults=true
  assert.deepEqual(
    sanitizeServerDevConfig({ geminiTemperature: null }),
    { geminiTemperature: null }
  );
  assert.deepEqual(
    sanitizeServerDevConfig(
      { geminiTemperature: null, maxEndpointDelayMs: 1500, sonioxRegion: 'global' },
      { stripDefaults: true }
    ),
    { sonioxRegion: 'global' }
  );
});

test('default dev config values match tuned runtime defaults and updated setting descriptions', () => {
  assert.equal(DEFAULT_CLIENT_DEV_CONFIG.speechGateIdleRmsMin, 0.001);
  assert.equal(DEFAULT_CLIENT_DEV_CONFIG.speechGatePlaybackRmsMin, 0.003);
  assert.equal(DEFAULT_CLIENT_DEV_CONFIG.idleSilencePauseMs, 30_000);
  assert.equal(DEFAULT_CLIENT_DEV_CONFIG.outputBusGain, 0.88);
  assert.equal(DEFAULT_CLIENT_DEV_CONFIG.ttsOnsetRampMs, 20);
  assert.equal(DEFAULT_CLIENT_DEV_CONFIG.playbackFirstBurstCushionMs, 55);
  assert.equal(DEFAULT_SERVER_DEV_CONFIG.maxEndpointDelayMs, 1500);
  assert.equal(DEFAULT_SERVER_DEV_CONFIG.fastTrailingSettleMs, 90);
  assert.equal(DEFAULT_SERVER_DEV_CONFIG.fastMaxSettleMs, 320);

  const strictSpec = DEV_SETTING_SPECS.find(
    (spec) => spec.key === 'languageHintsStrict'
  );
  assert.ok(strictSpec);
  assert.equal(
    strictSpec.description,
    'auto = strict single-language hints for manual/directional streams, soft bilingual hints for Auto Live; on = force strict; off = allow all languages'
  );
  const regionSpec = DEV_SETTING_SPECS.find(
    (spec) => spec.key === 'sonioxRegion'
  );
  assert.ok(regionSpec && regionSpec.control === 'select');
  assert.equal(
    regionSpec.options?.find((opt) => opt.value === 'auto')?.label,
    'Auto (uses server SONIOX_REGION)'
  );
  const lookaheadSpec = DEV_SETTING_SPECS.find(
    (spec) => spec.key === 'agentTextLookaheadMs'
  );
  assert.ok(lookaheadSpec);
  assert.equal(lookaheadSpec.scope, 'server');
  assert.equal(lookaheadSpec.section, 'server-echo-gathering');
  assert.equal(lookaheadSpec.control, 'number');
  assert.equal(lookaheadSpec.defaultValue, 700);
  assert.equal(lookaheadSpec.min, 80);
  assert.equal(lookaheadSpec.max, 1200);
  assert.equal(lookaheadSpec.step, 50);
  assert.equal(lookaheadSpec.integer, true);
  assert.equal(lookaheadSpec.unit, 'ms');
  assert.equal(lookaheadSpec.applyMode, 'live');
  assert.equal(DEFAULT_SERVER_DEV_CONFIG.agentTextLookaheadMs, 700);
});

test('agentTextLookaheadMs sanitizes, clamps, and resolves bounds within 80..1200 ms', () => {
  assert.deepEqual(sanitizeServerDevConfig({ agentTextLookaheadMs: 10 }), {
    agentTextLookaheadMs: 80,
  });
  assert.deepEqual(sanitizeServerDevConfig({ agentTextLookaheadMs: 9999 }), {
    agentTextLookaheadMs: 1200,
  });
  assert.deepEqual(sanitizeServerDevConfig({ agentTextLookaheadMs: 749.6 }), {
    agentTextLookaheadMs: 750,
  });
  assert.deepEqual(sanitizeServerDevConfig({ agentTextLookaheadMs: 'fast' }), {});
  assert.equal(
    resolveServerDevConfig({ agentTextLookaheadMs: 950 }).agentTextLookaheadMs,
    950
  );
  assert.equal(resolveServerDevConfig().agentTextLookaheadMs, 700);
});

test('simultaneous speech dev config keys validate, clamp, and resolve with expected defaults', () => {
  assert.equal(DEFAULT_CLIENT_DEV_CONFIG.simultaneousSpeakerDuckGain, 0.62);
  assert.equal(DEFAULT_SERVER_DEV_CONFIG.simultaneousMinStartChars, 22);

  const clientSpec = DEV_SETTING_SPECS.find(
    (spec) => spec.key === 'simultaneousSpeakerDuckGain'
  );
  assert.ok(clientSpec);
  assert.equal(clientSpec.scope, 'client');
  assert.equal(clientSpec.section, 'duplex-playback');
  assert.equal(clientSpec.control, 'number');
  assert.equal(clientSpec.defaultValue, 0.62);
  assert.equal(clientSpec.min, 0.35);
  assert.equal(clientSpec.max, 1.0);
  assert.equal(clientSpec.step, 0.05);
  assert.equal(clientSpec.unit, 'x');
  assert.equal(clientSpec.applyMode, 'live');

  assert.deepEqual(
    sanitizeClientDevConfig({ simultaneousSpeakerDuckGain: 0.1 }),
    { simultaneousSpeakerDuckGain: 0.35 }
  );
  assert.deepEqual(
    sanitizeClientDevConfig({ simultaneousSpeakerDuckGain: 5 }),
    { simultaneousSpeakerDuckGain: 1 }
  );
  assert.deepEqual(
    sanitizeClientDevConfig({ simultaneousSpeakerDuckGain: 'loud' }),
    {}
  );
  assert.equal(
    resolveClientDevConfig({ simultaneousSpeakerDuckGain: 0.5 })
      .simultaneousSpeakerDuckGain,
    0.5
  );

  const serverSpec = DEV_SETTING_SPECS.find(
    (spec) => spec.key === 'simultaneousMinStartChars'
  );
  assert.ok(serverSpec);
  assert.equal(serverSpec.scope, 'server');
  assert.equal(serverSpec.section, 'server-tts');
  assert.equal(serverSpec.control, 'number');
  assert.equal(serverSpec.defaultValue, 22);
  assert.equal(serverSpec.min, 8);
  assert.equal(serverSpec.max, 80);
  assert.equal(serverSpec.step, 2);
  assert.equal(serverSpec.integer, true);
  assert.equal(serverSpec.unit, 'chars');
  assert.equal(serverSpec.applyMode, 'live');

  assert.deepEqual(
    sanitizeServerDevConfig({ simultaneousMinStartChars: 3 }),
    { simultaneousMinStartChars: 8 }
  );
  assert.deepEqual(
    sanitizeServerDevConfig({ simultaneousMinStartChars: 999 }),
    { simultaneousMinStartChars: 80 }
  );
  assert.deepEqual(
    sanitizeServerDevConfig({ simultaneousMinStartChars: 21.6 }),
    { simultaneousMinStartChars: 22 }
  );
  assert.deepEqual(
    sanitizeServerDevConfig({ simultaneousMinStartChars: '22' }),
    {}
  );
  assert.equal(
    resolveServerDevConfig({ simultaneousMinStartChars: 30 })
      .simultaneousMinStartChars,
    30
  );
});

test('resolveClientDevConfig and resolveServerDevConfig enforce cross-field invariants on single-sided overrides', () => {
  // Raising min above default max raises max
  const clientMinRaised = resolveClientDevConfig({ echoDecayMinMs: 1200 });
  assert.equal(clientMinRaised.echoDecayMinMs, 1200);
  assert.equal(clientMinRaised.echoDecayMaxMs, 1200);

  // Lowering max below default min lowers min so user override takes effect cleanly
  const clientMaxLowered = resolveClientDevConfig({ echoDecayMaxMs: 200 });
  assert.equal(clientMaxLowered.echoDecayMinMs, 200);
  assert.equal(clientMaxLowered.echoDecayMaxMs, 200);

  // Server TTS break/thai max
  const ttsMinRaised = resolveServerDevConfig({ streamingTtsMinBreakChars: 96 });
  assert.equal(ttsMinRaised.streamingTtsMinBreakChars, 96);
  assert.equal(ttsMinRaised.streamingTtsThaiMaxChars, 96);

  const ttsMaxLowered = resolveServerDevConfig({ streamingTtsThaiMaxChars: 16 });
  assert.equal(ttsMaxLowered.streamingTtsMinBreakChars, 16);
  assert.equal(ttsMaxLowered.streamingTtsThaiMaxChars, 16);

  // Server fast settle windows
  const settleMinRaised = resolveServerDevConfig({ fastTrailingSettleMs: 1400 });
  assert.equal(settleMinRaised.fastTrailingSettleMs, 1400);
  assert.equal(settleMinRaised.fastMaxSettleMs, 1400);

  const settleMaxLowered = resolveServerDevConfig({ fastMaxSettleMs: 50 });
  assert.equal(settleMaxLowered.fastTrailingSettleMs, 50);
  assert.equal(settleMaxLowered.fastMaxSettleMs, 50);
});

test('getEffectiveClientDevConfig, getEffectiveServerDevOverrides, and countModifiedDevSettings honor enabled and showHud semantics', () => {
  const savedOverrides: DevSettingsState = {
    enabled: false,
    showHud: true,
    client: {
      highPassCutoffHz: 110,
      echoCancellation: true, // default -> does not count as modified
    },
    server: {
      maxEndpointDelayMs: 1200,
      geminiThinkingLevel: 'minimal',
    },
  };

  // Counts non-default saved overrides even while Dev Mode is paused
  assert.equal(countModifiedDevSettings(savedOverrides), 3);

  // Disabled Dev Mode restores 100% stock behavior without deleting saved overrides
  assert.deepEqual(
    getEffectiveClientDevConfig(savedOverrides),
    DEFAULT_CLIENT_DEV_CONFIG
  );
  assert.deepEqual(getEffectiveServerDevOverrides(savedOverrides), {});

  // Enabled + showHud forces emitTurnTelemetry: true on effective server overrides
  const enabledWithHud: DevSettingsState = {
    ...savedOverrides,
    enabled: true,
    showHud: true,
  };
  assert.equal(getEffectiveClientDevConfig(enabledWithHud).highPassCutoffHz, 110);
  assert.deepEqual(getEffectiveServerDevOverrides(enabledWithHud), {
    maxEndpointDelayMs: 1200,
    geminiThinkingLevel: 'minimal',
    emitTurnTelemetry: true,
  });

  // Enabled without showHud does not inject emitTurnTelemetry
  const enabledNoHud: DevSettingsState = {
    ...savedOverrides,
    enabled: true,
    showHud: false,
  };
  assert.deepEqual(getEffectiveServerDevOverrides(enabledNoHud), {
    maxEndpointDelayMs: 1200,
    geminiThinkingLevel: 'minimal',
  });
});

function withMockWindowLocalStorage(
  fn: (store: Map<string, string>) => void
): void {
  const store = new Map<string, string>();
  const mockWindow = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    },
  };
  const globalRecord = globalThis as Record<string, unknown>;
  const hadWindow = Object.prototype.hasOwnProperty.call(globalRecord, 'window');
  const prevWindow = globalRecord.window;
  globalRecord.window = mockWindow;

  try {
    fn(store);
  } finally {
    if (hadWindow) {
      globalRecord.window = prevWindow;
    } else {
      delete globalRecord.window;
    }
  }
}

test('loadDevSettings and saveDevSettings are SSR-safe and round-trip sparse overrides via localStorage', () => {
  // In Node without window, load returns fresh defaults and save is a no-op
  assert.deepEqual(loadDevSettings(), DEFAULT_DEV_SETTINGS_STATE);
  saveDevSettings({
    enabled: true,
    showHud: true,
    client: { highPassCutoffHz: 90 },
    server: { maxEndpointDelayMs: 1100 },
  });

  // Mock browser window.localStorage
  withMockWindowLocalStorage((store) => {
    assert.deepEqual(loadDevSettings(), DEFAULT_DEV_SETTINGS_STATE);

    saveDevSettings({
      enabled: true,
      showHud: true,
      client: {
        highPassCutoffHz: 95,
        echoCancellation: true, // default stripped before persistence
      },
      server: {
        maxEndpointDelayMs: 1150,
        sonioxRegion: 'auto', // default stripped
      },
    });

    const rawStored = store.get(DEV_SETTINGS_STORAGE_KEY);
    assert.ok(rawStored);
    assert.deepEqual(JSON.parse(rawStored), {
      enabled: true,
      showHud: true,
      client: { highPassCutoffHz: 95 },
      server: { maxEndpointDelayMs: 1150 },
    });

    assert.deepEqual(loadDevSettings(), {
      enabled: true,
      showHud: true,
      client: { highPassCutoffHz: 95 },
      server: { maxEndpointDelayMs: 1150 },
    });

    // Corrupt JSON recovers cleanly
    store.set(DEV_SETTINGS_STORAGE_KEY, '{not-valid-json');
    assert.deepEqual(loadDevSettings(), DEFAULT_DEV_SETTINGS_STATE);

    // sanitizeDevSettingsState handles non-objects
    assert.deepEqual(sanitizeDevSettingsState('corrupt'), DEFAULT_DEV_SETTINGS_STATE);
  });
});

test('exportDevSettingsJson and parseImportedDevSettingsJson round-trip, clamp values, accept flat JSON, and report ignored keys', () => {
  const state: DevSettingsState = {
    enabled: true,
    showHud: false,
    client: {
      highPassCutoffHz: 85,
      duplexMode: 'half-duplex',
      echoCancellation: true, // default -> stripped on export
    },
    server: {
      maxEndpointDelayMs: 1300,
      geminiTemperature: 0.4,
      ttsVoiceEnToTh: 'Aoede',
    },
  };

  const exported = exportDevSettingsJson(state);
  const reimported = parseImportedDevSettingsJson(exported);
  assert.equal(reimported.ok, true);
  if (reimported.ok) {
    assert.deepEqual(reimported.client, {
      highPassCutoffHz: 85,
      duplexMode: 'half-duplex',
    });
    assert.deepEqual(reimported.server, {
      maxEndpointDelayMs: 1300,
      geminiTemperature: 0.4,
      ttsVoiceEnToTh: 'Aoede',
    });
    assert.equal(reimported.appliedCount, 5);
    assert.deepEqual(reimported.ignoredKeys, []);
  }

  // Structured import with unknown keys, invalid types, and out-of-range clamping
  const messyImport = parseImportedDevSettingsJson(
    JSON.stringify({
      version: 1,
      extraTop: true,
      client: {
        highPassCutoffHz: 500, // clamped to 250
        badClientKey: 1,
        echoCancellation: 'not-a-bool',
      },
      server: {
        maxClonedSpeakers: 99, // clamped to 6 (which is default -> stripped!)
        maxEndpointDelayMs: 250, // clamped to 500
        ttsVoiceEnToTh: 'UnknownVoice',
        rogueServerKey: 'x',
      },
    })
  );
  assert.equal(messyImport.ok, true);
  if (messyImport.ok) {
    assert.deepEqual(messyImport.client, { highPassCutoffHz: 250 });
    assert.deepEqual(messyImport.server, { maxEndpointDelayMs: 500 });
    assert.equal(messyImport.appliedCount, 2);
    assert.deepEqual(messyImport.ignoredKeys, [
      'extraTop',
      'client.badClientKey',
      'client.echoCancellation',
      'server.ttsVoiceEnToTh',
      'server.rogueServerKey',
    ]);
  }

  // Flat JSON object import partitions client & server keys cleanly
  const flatImport = parseImportedDevSettingsJson(
    JSON.stringify({
      highPassCutoffHz: 105,
      maxEndpointDelayMs: 1250,
      bogusFlat: 'ignored',
    })
  );
  assert.equal(flatImport.ok, true);
  if (flatImport.ok) {
    assert.deepEqual(flatImport.client, { highPassCutoffHz: 105 });
    assert.deepEqual(flatImport.server, { maxEndpointDelayMs: 1250 });
    assert.equal(flatImport.appliedCount, 2);
    assert.deepEqual(flatImport.ignoredKeys, ['bogusFlat']);
  }

  // Invalid inputs return ok: false
  assert.equal(parseImportedDevSettingsJson('').ok, false);
  assert.equal(parseImportedDevSettingsJson('{bad').ok, false);
  assert.equal(parseImportedDevSettingsJson('[]').ok, false);
  assert.equal(parseImportedDevSettingsJson('{"client": "nope"}').ok, false);
  assert.equal(parseImportedDevSettingsJson('{"server": 123}').ok, false);
});

test('sanitizeSpecValue edge cases: nullable-number invalid values, -0 normalization, 4-decimal rounding, select mismatches', () => {
  // nullable-number rejects all non-null non-finite/non-number values
  for (const bad of [
    undefined,
    '0.3',
    true,
    false,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    {},
    [],
  ]) {
    assert.deepEqual(sanitizeServerDevConfig({ geminiTemperature: bad }), {});
  }
  assert.deepEqual(sanitizeServerDevConfig({ geminiTemperature: null }), {
    geminiTemperature: null,
  });

  // nullable-number clamps [0, 1.5] and rounds to 4 decimals, normalizing -0 to +0
  const clampedTemp = sanitizeServerDevConfig({
    geminiTemperature: 9,
  });
  assert.equal(clampedTemp.geminiTemperature, 1.5);
  const clampedLow = sanitizeServerDevConfig({ geminiTemperature: -3 });
  assert.equal(clampedLow.geminiTemperature, 0);
  assert.equal(Object.is(clampedLow.geminiTemperature, 0), true);
  const negZeroTemp = sanitizeServerDevConfig({ geminiTemperature: -0 });
  assert.equal(negZeroTemp.geminiTemperature, 0);
  assert.equal(Object.is(negZeroTemp.geminiTemperature, 0), true);
  assert.equal(
    sanitizeServerDevConfig({ geminiTemperature: 0.123456 }).geminiTemperature,
    0.1235
  );
  assert.equal(
    sanitizeServerDevConfig({ geminiTemperature: 0.123454 }).geminiTemperature,
    0.1235
  );
  assert.equal(
    sanitizeServerDevConfig({ geminiTemperature: 0.123144 }).geminiTemperature,
    0.1231
  );

  // 4-decimal rounding on client numbers and integer rounding boundaries
  assert.equal(
    sanitizeClientDevConfig({ outputBusGain: 1.23456 }).outputBusGain,
    1.2346
  );
  assert.equal(
    sanitizeClientDevConfig({ outputBusGain: 1.23454 }).outputBusGain,
    1.2345
  );
  assert.equal(
    sanitizeClientDevConfig({ outputBusGain: 0.1 }).outputBusGain,
    0.2
  );
  assert.equal(sanitizeServerDevConfig({ coalesceMaxMerges: 2.5 }).coalesceMaxMerges, 3);
  assert.equal(sanitizeServerDevConfig({ coalesceMaxMerges: 2.4 }).coalesceMaxMerges, 2);
  assert.equal(sanitizeServerDevConfig({ maxContextTurns: -5 }).maxContextTurns, 0);

  // -0 and tiny negative fractions clamp/normalize to +0 for min=0 numeric fields
  const negZeroInt = sanitizeClientDevConfig({ highPassCutoffHz: -0 });
  assert.equal(Object.is(negZeroInt.highPassCutoffHz, 0), true);
  assert.equal(sanitizeClientDevConfig({ highPassCutoffHz: -12 }).highPassCutoffHz, 0);
  // Fields with non-zero minimum clamp up to that minimum instead of zero
  assert.equal(
    sanitizeClientDevConfig({ speechGateIdleRmsMin: -0.00001 })
      .speechGateIdleRmsMin,
    0.0003
  );
  assert.equal(
    Object.is(
      sanitizeServerDevConfig({ coalesceMaxMerges: -0.00001 }).coalesceMaxMerges,
      0
    ),
    true
  );

  // number control rejects null/strings/booleans/non-finite values
  assert.deepEqual(
    sanitizeClientDevConfig({
      highPassCutoffHz: null,
      speechGateHangoverMs: '1000',
      echoDecayMinMs: true,
      ttsOnsetRampMs: Number.NaN,
      outputBusGain: Number.POSITIVE_INFINITY,
    }),
    {}
  );

  // select controls use strict option equality (no string/number coercion)
  assert.deepEqual(
    sanitizeClientDevConfig({
      captureSampleRate: '16000',
      captureNodeMode: 'bogus',
      whisperSafeMode: null,
    }),
    {}
  );
  assert.deepEqual(
    sanitizeClientDevConfig({
      captureSampleRate: 8000,
      captureNodeMode: 'script-processor',
      whisperSafeMode: 'on',
    }),
    { captureSampleRate: 8000, captureNodeMode: 'script-processor', whisperSafeMode: 'on' }
  );
  assert.deepEqual(
    sanitizeServerDevConfig({
      sonioxRegion: 'moon',
      anthropicThinkingMode: 'adaptive_low',
      ttsVoiceEnToTh: 'NotAVoice',
    }),
    { anthropicThinkingMode: 'adaptive_low' }
  );
});

test('sanitizeDevSettingsState drops malformed nested client/server/root values, strips defaults, and returns fresh objects', () => {
  for (const raw of [
    null,
    undefined,
    [],
    'corrupt',
    42,
    true,
    new Date(),
    new Map(),
  ]) {
    const result = sanitizeDevSettingsState(raw);
    assert.deepEqual(result, { enabled: false, showHud: false, client: {}, server: {} });
    assert.notEqual(result, DEFAULT_DEV_SETTINGS_STATE);
    assert.notEqual(result.client, DEFAULT_DEV_SETTINGS_STATE.client);
    assert.notEqual(result.server, DEFAULT_DEV_SETTINGS_STATE.server);
  }

  const malformed = sanitizeDevSettingsState({
    enabled: 'true',
    showHud: 1,
    client: ['bad'],
    server: 'bad',
  });
  assert.deepEqual(malformed, { enabled: false, showHud: false, client: {}, server: {} });

  const sanitized = sanitizeDevSettingsState({
    enabled: true,
    showHud: false,
    client: {
      echoCancellation: true, // default -> stripped
      outputBusGain: 1.5,
      highPassCutoffHz: 'bad', // invalid -> dropped
      unknownClient: 1,
    },
    server: {
      maxEndpointDelayMs: 1500, // default -> stripped
      geminiTemperature: null, // default null -> stripped
      fastTrailingSettleMs: 120,
      fastMaxSettleMs: 50, // invariant raised to 120
      badServer: true,
    },
  });
  assert.deepEqual(sanitized, {
    enabled: true,
    showHud: false,
    client: { outputBusGain: 1.5 },
    server: { fastTrailingSettleMs: 120, fastMaxSettleMs: 120 },
  });

  // Mutating returned nested objects must not leak into subsequent calls
  sanitized.client.outputBusGain = 9;
  sanitized.server.fastTrailingSettleMs = 999;
  const fresh = sanitizeDevSettingsState(null);
  fresh.client.outputBusGain = 7;
  assert.deepEqual(sanitizeDevSettingsState(null).client, {});
  assert.deepEqual(DEFAULT_DEV_SETTINGS_STATE, {
    enabled: false,
    showHud: false,
    client: {},
    server: {},
  });
});

test('loadDevSettings/saveDevSettings swallow storage failures and recover from corrupt stored root types', () => {
  const store = new Map<string, string>();
  let throwGet = false;
  let throwSet = false;
  const mockWindow = {
    localStorage: {
      getItem: (key: string) => {
        if (throwGet) throw new Error('storage blocked');
        return store.get(key) ?? null;
      },
      setItem: (key: string, value: string) => {
        if (throwSet) throw new Error('quota exceeded');
        store.set(key, value);
      },
    },
  };
  const globalRecord = globalThis as Record<string, unknown>;
  const hadWindow = Object.prototype.hasOwnProperty.call(globalRecord, 'window');
  const prevWindow = globalRecord.window;
  globalRecord.window = mockWindow;

  try {
    // Corrupt stored root JSON types all recover to fresh defaults
    for (const raw of [
      'null',
      '[]',
      '"string"',
      '42',
      'true',
      '{"enabled":"yes","showHud":1,"client":[],"server":"bad"}',
    ]) {
      store.set(DEV_SETTINGS_STORAGE_KEY, raw);
      assert.deepEqual(loadDevSettings(), {
        enabled: false,
        showHud: false,
        client: {},
        server: {},
      });
    }

    // Valid stored state is sanitized with defaults stripped and invariants enforced
    store.set(
      DEV_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        enabled: true,
        showHud: true,
        client: {
          outputBusGain: 1.5,
          echoCancellation: true,
          invalid: 1,
        },
        server: {
          geminiTemperature: 0.35,
          fastTrailingSettleMs: 120,
          fastMaxSettleMs: 50,
          maxEndpointDelayMs: 1500,
        },
      })
    );
    assert.deepEqual(loadDevSettings(), {
      enabled: true,
      showHud: true,
      client: { outputBusGain: 1.5 },
      server: {
        geminiTemperature: 0.35,
        fastTrailingSettleMs: 120,
        fastMaxSettleMs: 120,
      },
    });

    // getItem throwing recovers cleanly
    throwGet = true;
    assert.deepEqual(loadDevSettings(), {
      enabled: false,
      showHud: false,
      client: {},
      server: {},
    });
    throwGet = false;

    // setItem throwing is swallowed after sanitizing input
    let attemptedValue = '';
    mockWindow.localStorage.setItem = (_key: string, value: string) => {
      attemptedValue = value;
      throw new Error('quota exceeded');
    };
    assert.doesNotThrow(() => {
      saveDevSettings({
        enabled: true,
        showHud: false,
        client: { outputBusGain: 1.75, echoCancellation: true },
        server: { maxEndpointDelayMs: 1500, maxContextTurns: 2 },
      });
    });
    assert.deepEqual(JSON.parse(attemptedValue), {
      enabled: true,
      showHud: false,
      client: { outputBusGain: 1.75 },
      server: { maxContextTurns: 2 },
    });
    throwSet = true;
    assert.doesNotThrow(() => {
      saveDevSettings({
        enabled: false,
        showHud: false,
        client: {},
        server: {},
      });
    });
  } finally {
    if (hadWindow) {
      globalRecord.window = prevWindow;
    } else {
      delete globalRecord.window;
    }
  }
});

test('parseImportedDevSettingsJson enforces size/type/root/envelope validation and ignored-key ordering', () => {
  const invalidInputs: unknown[] = [null, undefined, 123, {}, []];
  for (const bad of invalidInputs) {
    assert.deepEqual(
      parseImportedDevSettingsJson(bad as string),
      { ok: false, error: 'Please paste valid JSON settings.' }
    );
  }
  assert.deepEqual(parseImportedDevSettingsJson('   \n\t '), {
    ok: false,
    error: 'Please paste valid JSON settings.',
  });

  // Exact MAX_IMPORT_JSON_CHARS boundary (100_000 accepted, 100_001 rejected)
  const exactLimit = `{}${' '.repeat(99998)}`;
  assert.equal(exactLimit.length, 100000);
  const atLimit = parseImportedDevSettingsJson(exactLimit);
  assert.equal(atLimit.ok, true);
  if (atLimit.ok) {
    assert.deepEqual(atLimit.client, {});
    assert.deepEqual(atLimit.server, {});
    assert.equal(atLimit.appliedCount, 0);
    assert.deepEqual(atLimit.ignoredKeys, []);
  }
  const overLimit = `{}${' '.repeat(99999)}`;
  assert.equal(overLimit.length, 100001);
  assert.deepEqual(parseImportedDevSettingsJson(overLimit), {
    ok: false,
    error: 'JSON payload is too large.',
  });
  // Oversized payload check runs for non-empty content regardless of valid JSON syntax
  const hugeInvalid = `x${' '.repeat(100001)}`;
  assert.deepEqual(parseImportedDevSettingsJson(hugeInvalid), {
    ok: false,
    error: 'JSON payload is too large.',
  });
  // Whitespace-only huge input is caught by the earlier empty-trim check
  const hugeWhitespace = ` ${' '.repeat(100001)}`;
  assert.deepEqual(parseImportedDevSettingsJson(hugeWhitespace), {
    ok: false,
    error: 'Please paste valid JSON settings.',
  });

  assert.deepEqual(parseImportedDevSettingsJson('{bad'), {
    ok: false,
    error: 'Invalid JSON syntax.',
  });
  for (const root of ['null', '[]', '"x"', '42', 'true']) {
    assert.deepEqual(parseImportedDevSettingsJson(root), {
      ok: false,
      error: 'JSON root must be an object.',
    }, `root ${root}`);
  }

  // Scoped client/server must be plain objects when present (null/array/primitive rejected)
  for (const badClient of [null, 'x', 1, true, []]) {
    assert.deepEqual(
      parseImportedDevSettingsJson(JSON.stringify({ client: badClient })),
      { ok: false, error: '"client" must be a JSON object.' }
    );
  }
  for (const badServer of [null, 'x', 1, false, []]) {
    assert.deepEqual(
      parseImportedDevSettingsJson(JSON.stringify({ server: badServer })),
      { ok: false, error: '"server" must be a JSON object.' }
    );
  }

  // Scoped envelope: unknown top-level keys are ignored (even if they match flat keys);
  // invalid nested keys reported after top-level keys; default-valued valid keys stripped
  // without appearing in ignoredKeys.
  const scoped = parseImportedDevSettingsJson(
    JSON.stringify({
      version: 1,
      enabled: true,
      showHud: false,
      client: {
        highPassCutoffHz: 120,
        echoCancellation: true,
        badClient: 1,
      },
      server: {
        maxEndpointDelayMs: 1300,
        geminiTemperature: null,
        badServer: 'x',
      },
      maxEndpointDelayMs: 9999,
      rogueTop: true,
      nested: { client: {} },
    })
  );
  assert.equal(scoped.ok, true);
  if (scoped.ok) {
    assert.deepEqual(scoped.client, { highPassCutoffHz: 120 });
    assert.deepEqual(scoped.server, { maxEndpointDelayMs: 1300 });
    assert.equal(scoped.appliedCount, 2);
    assert.deepEqual(scoped.ignoredKeys, [
      'maxEndpointDelayMs',
      'rogueTop',
      'nested',
      'client.badClient',
      'server.badServer',
    ]);
  }

  // Flat fallback: unknown keys first (original order), then invalid known client keys,
  // then invalid known server keys; meta keys are silently skipped, never reported.
  const flat = parseImportedDevSettingsJson(
    JSON.stringify({
      foo: 1,
      maxEndpointDelayMs: 'bad',
      highPassCutoffHz: 'bad',
      version: 9,
      enabled: true,
      showHud: true,
      outputBusGain: 1.5,
      echoCancellation: false,
      bar: 2,
    })
  );
  assert.equal(flat.ok, true);
  if (flat.ok) {
    assert.deepEqual(flat.client, {
      outputBusGain: 1.5,
      echoCancellation: false,
    });
    assert.deepEqual(flat.server, {});
    assert.equal(flat.appliedCount, 2);
    assert.deepEqual(flat.ignoredKeys, [
      'foo',
      'bar',
      'highPassCutoffHz',
      'maxEndpointDelayMs',
    ]);
  }

  // All-invalid flat known values report every invalid key and apply nothing
  const allInvalid = parseImportedDevSettingsJson(
    JSON.stringify({
      highPassCutoffHz: 'nope',
      maxEndpointDelayMs: null,
    })
  );
  assert.equal(allInvalid.ok, true);
  if (allInvalid.ok) {
    assert.deepEqual(allInvalid.client, {});
    assert.deepEqual(allInvalid.server, {});
    assert.equal(allInvalid.appliedCount, 0);
    assert.deepEqual(allInvalid.ignoredKeys, [
      'highPassCutoffHz',
      'maxEndpointDelayMs',
    ]);
  }
});
