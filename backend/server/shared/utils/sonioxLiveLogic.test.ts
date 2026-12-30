import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_TURN_COALESCE_BILINGUAL_GRACE_FAST_MS,
  AUTO_TURN_COALESCE_BILINGUAL_GRACE_MS,
  AUTO_TURN_COALESCE_BILINGUAL_GRACE_RELAXED_MS,
  AUTO_TURN_COALESCE_CONNECTOR_FAST_MS,
  AUTO_TURN_COALESCE_CONNECTOR_MS,
  AUTO_TURN_COALESCE_CONTINUATION_TIMEOUT_MS,
  AUTO_TURN_COALESCE_MAX_TOTAL_HOLD_MS,
  AUTO_TURN_COALESCE_NUMBER_FAST_MS,
  AUTO_TURN_COALESCE_NUMBER_MS,
  AUTO_TURN_COALESCE_NUMBER_RELAXED_MS,
  DEFAULT_AGENT_TEXT_LOOKAHEAD_MS,
  MAX_AGENT_TEXT_LOOKAHEAD_MS,
  MIN_AGENT_TEXT_LOOKAHEAD_MS,
  SONIOX_CONTEXT_MAX_TERMS,
  SONIOX_LIVE_MODEL,
  SONIOX_MAX_ENDPOINT_DELAY_FAST_MS,
  SONIOX_MAX_ENDPOINT_DELAY_GATHERING_FAST_MS,
  SONIOX_MAX_ENDPOINT_DELAY_GATHERING_MS,
  SONIOX_MAX_ENDPOINT_DELAY_GATHERING_RELAXED_MS,
  SONIOX_MAX_ENDPOINT_DELAY_MS,
  SONIOX_MAX_ENDPOINT_DELAY_RELAXED_MS,
  SONIOX_PRO_LIVE_TEXT_MODEL,
  SONIOX_PRO_LIVE_VOICE_MODEL,
  SonioxAutoTurnCoalescer,
  SonioxLiveTurnAssembler,
  SonioxSessionContextTracker,
  applySpeakerMemoryCorrectionsToTranscript,
  buildSonioxLiveStartConfig,
  buildSonioxToGeminiLiveSystemInstruction,
  buildSonioxToGeminiLiveTurnPrompt,
  buildSonioxToneUpdateCue,
  canMergeAutoLiveTurns,
  checkEntitySurvival,
  computeThirdLangRatio,
  extractStreamingTtsChunk,
  extractStreamingTtsGraphemeSafePrefix,
  isInvalidLiveTranslationOutput,
  isLowConfidenceAutoNoiseFragment,
  isSonioxLiveEnabled,
  isStaleContextParrotOutput,
  isStandaloneHesitationFiller,
  mergeCompletedSonioxTurns,
  pickSonioxGeminiSlotForTurn,
  resolveAgentTextTargetChars,
  resolveAutoTurnCoalesceDelayMs,
  resolveLaneAwareTurnLanguages,
  resolveSonioxGeminiSlotPlan,
  resolveSonioxTurnLanguages,
  restoreMissingQuestionMark,
  shouldAwaitGeminiPrewarmBeforeReady,
  shouldBufferShortTurnOutput,
  shouldPushTurnToSessionContext,
  shouldReleaseLiveOpeningBuffer,
  type CompletedSonioxTurn,
  type SonioxStreamMessage,
} from './sonioxLiveLogic.ts';
import { calibrateTokenConfidence } from './confidenceCalibration.ts';

test('isSonioxLiveEnabled treats unset, empty, and "unused" as disabled', () => {
  assert.equal(isSonioxLiveEnabled(undefined), false);
  assert.equal(isSonioxLiveEnabled(null), false);
  assert.equal(isSonioxLiveEnabled(''), false);
  assert.equal(isSonioxLiveEnabled('   '), false);
  assert.equal(isSonioxLiveEnabled('unused'), false);
  assert.equal(isSonioxLiveEnabled(' UNUSED '), false);
  assert.equal(isSonioxLiveEnabled('sk_live_test_123'), true);
});

test('buildSonioxLiveStartConfig builds two-way auto live config with Estonian and Thai', () => {
  const cfg = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'et',
    turnMode: 'auto',
    tone: 'couple',
    enSpeakerName: 'Mart',
    thSpeakerName: 'Ploy',
    recentContext: [
      {
        speaker: 'et',
        originalText: 'Tere hommikust',
        translatedText: 'อรุณสวัสดิ์นะ',
      },
    ],
    speakerMemory: {
      vocabulary: ['Kadriorg', 'ส้มตำ'],
      corrections: [],
    },
  });

  assert.equal(cfg.model, SONIOX_LIVE_MODEL);
  assert.equal(cfg.audio_format, 'pcm_s16le');
  assert.equal(cfg.sample_rate, 16000);
  assert.equal(cfg.num_channels, 1);
  assert.deepEqual(cfg.language_hints, ['et', 'th']);
  // Pair hints stay non-strict by default (multi-language strict mode degrades
  // bilingual LID and forces ambient noise into hinted words).
  assert.equal(cfg.language_hints_strict, undefined);
  assert.equal(cfg.enable_language_identification, true);
  assert.equal(cfg.enable_endpoint_detection, true);
  assert.equal(cfg.max_endpoint_delay_ms, 1500);
  assert.equal(cfg.enable_agent_text_input, true);
  assert.equal(cfg.enable_reconnect, true);
  assert.equal(cfg.idle_timeout_ms, 20000);
  assert.equal(cfg.endpoint_latency_adjustment_level, 1);
  assert.equal(cfg.endpoint_sensitivity, 0.0);
  assert.ok(
    cfg.context?.general?.some(
      (g) =>
        g.key === 'languages' &&
        g.value === 'spoken Thai (colloquial and polite) and spoken Estonian'
    )
  );
  assert.equal(cfg.translation, undefined);
  assert.ok(cfg.context?.terms?.includes('Mart'));
  assert.ok(cfg.context?.terms?.includes('Ploy'));
  assert.ok(cfg.context?.terms?.includes('Kadriorg'));
  assert.ok(cfg.context?.terms?.includes('ส้มตำ'));
  assert.equal(cfg.context?.text, undefined);
});

test('buildSonioxLiveStartConfig builds one-way manual config and filters generic names', () => {
  const cfg = buildSonioxLiveStartConfig({
    direction: 'et-to-th',
    partnerLang: 'et',
    turnMode: 'manual',
    tone: 'polite',
    enSpeakerName: 'You',
    thSpeakerName: 'Partner',
  });

  assert.equal(cfg.enable_endpoint_detection, false);
  assert.equal(cfg.max_endpoint_delay_ms, undefined);
  assert.equal(cfg.endpoint_sensitivity, undefined);
  assert.equal(cfg.endpoint_latency_adjustment_level, undefined);
  assert.deepEqual(cfg.language_hints, ['et', 'th']);
  assert.equal(cfg.language_hints_strict, undefined);
  assert.equal(cfg.translation, undefined);
  assert.equal(cfg.context?.terms, undefined);
});

test('buildSonioxLiveStartConfig passes explicit pair language_hints with non-strict LID on manual, auto, and directional streams', () => {
  const cases: Array<{
    direction: 'en-to-th' | 'et-to-th' | 'th-to-en' | 'th-to-et';
    partnerLang: 'en' | 'et';
    expectedHint: string[];
  }> = [
    { direction: 'en-to-th', partnerLang: 'en', expectedHint: ['en', 'th'] },
    { direction: 'et-to-th', partnerLang: 'et', expectedHint: ['et', 'th'] },
    { direction: 'th-to-en', partnerLang: 'en', expectedHint: ['en', 'th'] },
    { direction: 'th-to-et', partnerLang: 'et', expectedHint: ['et', 'th'] },
  ];

  for (const item of cases) {
    const cfg = buildSonioxLiveStartConfig({
      direction: item.direction,
      partnerLang: item.partnerLang,
      turnMode: 'manual',
      tone: 'couple',
    });
    assert.deepEqual(cfg.language_hints, item.expectedHint);
    assert.equal(cfg.language_hints_strict, undefined);
    assert.equal(cfg.enable_language_identification, true);
    assert.equal(cfg.enable_endpoint_detection, false);

    // Directional Auto Live also carries pair hints with non-strict LID by default.
    const autoCfg = buildSonioxLiveStartConfig({
      direction: item.direction,
      partnerLang: item.partnerLang,
      turnMode: 'auto',
      tone: 'couple',
    });
    assert.deepEqual(autoCfg.language_hints, item.expectedHint);
    assert.equal(autoCfg.language_hints_strict, undefined);
    assert.equal(autoCfg.enable_language_identification, true);
    assert.equal(autoCfg.enable_endpoint_detection, true);
  }

  // 'auto' and 'off' keep strict hints omitted; explicit 'on' forces true.
  const biAutoCfg = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
  });
  assert.deepEqual(biAutoCfg.language_hints, ['en', 'th']);
  assert.equal(biAutoCfg.language_hints_strict, undefined);
  const biAutoStrictOnCfg = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'et',
    turnMode: 'auto',
    tone: 'couple',
    languageHintsStrict: 'on',
  });
  assert.deepEqual(biAutoStrictOnCfg.language_hints, ['et', 'th']);
  assert.equal(biAutoStrictOnCfg.language_hints_strict, true);
  const biAutoStrictOffCfg = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'et',
    turnMode: 'auto',
    tone: 'couple',
    languageHintsStrict: 'off',
  });
  assert.deepEqual(biAutoStrictOffCfg.language_hints, ['et', 'th']);
  assert.equal(biAutoStrictOffCfg.language_hints_strict, undefined);
});

test('SONIOX_MAX_ENDPOINT_DELAY_MS stays inside Soniox 500..3000ms bounds', () => {
  assert.equal(SONIOX_MAX_ENDPOINT_DELAY_MS, 1500);
});

test('computeThirdLangRatio exempts Thai Unicode script mis-tagged as lo/vi/km/my from third-language noise', () => {
  assert.equal(
    computeThirdLangRatio(
      [
        { text: 'สวัสดีครับ', language: 'lo' },
        { text: 'ไปกินข้าวกันไหม', language: 'vi' },
      ],
      'en'
    ),
    undefined
  );
  assert.equal(
    computeThirdLangRatio(
      [
        { text: 'hello', language: 'en' },
        { text: 'ขอบคุณครับ', language: 'lo' },
      ],
      'en'
    ),
    undefined
  );
  assert.equal(
    computeThirdLangRatio([{ text: 'xin chào', language: 'vi' }], 'en'),
    1
  );
});

test('SonioxLiveTurnAssembler emits only finalized deltas and completes on <end> in auto mode', () => {
  const assembler = new SonioxLiveTurnAssembler('auto');

  const r1 = assembler.pushMessage({
    tokens: [
      { text: 'Tere', is_final: false, language: 'et', translation_status: 'original' },
    ],
  });
  assert.equal(r1.inputDelta, '');
  assert.equal(r1.completedTurn, null);

  const r2 = assembler.pushMessage({
    tokens: [
      { text: 'Tere ', is_final: true, language: 'et', translation_status: 'original' },
      { text: 'kallis', is_final: false, language: 'et', translation_status: 'original' },
      { text: 'สวัสดี', is_final: true, translation_status: 'translation' },
    ],
  });
  assert.equal(r2.inputDelta, 'Tere ');
  assert.equal(r2.completedTurn, null);

  const r3 = assembler.pushMessage({
    tokens: [
      { text: 'kallis', is_final: true, language: 'et', translation_status: 'original' },
      { text: 'ที่รัก', is_final: true, translation_status: 'translation' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(r3.inputDelta, 'kallis');
  assert.ok(r3.completedTurn);
  assert.equal(r3.completedTurn?.text, 'Tere kallis');
  assert.equal(r3.completedTurn?.detectedLangHint, 'et');
  assert.equal(r3.completedTurn?.fallbackTranslation, 'สวัสดีที่รัก');
  assert.equal(r3.completedTurn?.reason, 'endpoint');
  assert.equal(assembler.hasPendingText(), false);
});

test('SonioxLiveTurnAssembler holds manual turn across pauses until finalize or forceFlushNow', () => {
  const assembler = new SonioxLiveTurnAssembler('manual');

  const r1 = assembler.pushMessage({
    tokens: [
      { text: 'Ma lähen ', is_final: true, language: 'et' },
      { text: '<end>', is_final: true },
    ],
  });
  // Must NOT auto-split during manual push-to-talk
  assert.equal(r1.inputDelta, 'Ma lähen ');
  assert.equal(r1.completedTurn, null);

  const r2 = assembler.pushMessage({
    tokens: [{ text: 'koju', is_final: false, language: 'et' }],
  });
  assert.equal(r2.inputDelta, '');
  assert.equal(r2.completedTurn, null);

  assembler.markPendingFlush();
  const forced = assembler.forceFlushNow();
  assert.ok(forced);
  assert.equal(forced?.text, 'Ma lähen koju');
  assert.equal(forced?.unemittedInputDelta, 'koju');
  assert.equal(forced?.detectedLangHint, 'et');
  assert.equal(forced?.reason, 'timeout');
});

test('SonioxLiveTurnAssembler surfaces upstream Soniox errors', () => {
  const assembler = new SonioxLiveTurnAssembler('auto');
  const res = assembler.pushMessage({
    error_code: 401,
    error_message: 'Invalid API key',
  });
  assert.equal(res.error, 'Invalid API key');
  assert.equal(res.completedTurn, null);
});

test('resolveSonioxTurnLanguages respects direction and Thai script override', () => {
  assert.deepEqual(
    resolveSonioxTurnLanguages({
      text: 'Hello there',
      direction: 'en-to-th',
      partnerLang: 'en',
      detectedLangHint: 'th',
    }),
    { sourceLang: 'en', targetLang: 'th' }
  );

  // Auto mode with Estonian hint
  assert.deepEqual(
    resolveSonioxTurnLanguages({
      text: 'Kuidas läheb?',
      direction: 'auto',
      partnerLang: 'et',
      detectedLangHint: 'et',
    }),
    { sourceLang: 'et', targetLang: 'th' }
  );

  // Thai Unicode script overrides a mistaken Latin hint
  assert.deepEqual(
    resolveSonioxTurnLanguages({
      text: 'กินข้าวหรือยังคะ',
      direction: 'auto',
      partnerLang: 'et',
      detectedLangHint: 'et',
    }),
    { sourceLang: 'th', targetLang: 'et' }
  );
});

test('buildSonioxToGeminiLiveSystemInstruction and turn prompt align couple/polite/casual particles, Estonian rules, text mode, and memory', () => {
  const sys = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'et',
    tone: 'couple',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    enSpeakerName: 'Mart',
    thSpeakerName: 'Ploy',
    speakerMemory: {
      vocabulary: ['Kadriorg'],
      corrections: [{ id: '1', heard: 'pad thai', meant: 'ผัดไทย', lang: 'th' }],
    },
  });

  assert.match(sys, /Estonian/);
  assert.match(sys, /6\. For Estonian output/);
  assert.match(sys, /never Finnish/i);
  assert.match(sys, /avoid stiff คุณ\/ฉัน or formal ครับ\/ค่ะ/);
  assert.match(sys, /Mart, Ploy/);
  assert.match(sys, /Kadriorg/);
  assert.match(sys, /ผัดไทย/);

  const textSys = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'et',
    tone: 'polite',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    outputMode: 'text',
  });
  assert.match(textSys, /1\. Output ONLY/);
  assert.match(textSys, /write idiomatic, native Estonian/i);

  const etToThCouple = buildSonioxToGeminiLiveTurnPrompt({
    text: 'Tere hommikust, kallis!',
    sourceLang: 'et',
    targetLang: 'th',
    tone: 'couple',
    speakerGender: 'male',
  });
  assert.equal(
    etToThCouple,
    '[Translate Estonian -> Thai | tone: couple | speaker: male partner (warm couple นะ/จัง/เลย, no stiff ครับ)]\n<source_utterance lang="et" target="th">Tere hommikust, kallis!</source_utterance>'
  );

  const etToThPolite = buildSonioxToGeminiLiveTurnPrompt({
    text: 'Tere päevast',
    sourceLang: 'et',
    targetLang: 'th',
    tone: 'polite',
    speakerGender: 'female',
  });
  assert.equal(
    etToThPolite,
    '[Translate Estonian -> Thai | tone: polite | speaker: female (ค่ะ/คะ/นะคะ)]\n<source_utterance lang="et" target="th">Tere päevast</source_utterance>'
  );

  const etToThCasual = buildSonioxToGeminiLiveTurnPrompt({
    text: 'Näeme hiljem',
    sourceLang: 'et',
    targetLang: 'th',
    tone: 'casual',
    speakerGender: 'male',
  });
  assert.equal(
    etToThCasual,
    '[Translate Estonian -> Thai | tone: casual | speaker: male (casual นะ/เลย/อะ, no formal ครับ)]\n<source_utterance lang="et" target="th">Näeme hiljem</source_utterance>'
  );

  const thToEt = buildSonioxToGeminiLiveTurnPrompt({
    text: 'กินข้าวหรือยังคะ',
    sourceLang: 'th',
    targetLang: 'et',
    tone: 'couple',
    speakerGender: 'female',
  });
  assert.equal(
    thToEt,
    '[Translate Thai -> Estonian | tone: couple]\n<source_utterance lang="th" target="et">กินข้าวหรือยังคะ</source_utterance>'
  );

  const politeEtToThSys = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'et',
    tone: 'polite',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    directionLock: 'to-th',
  });
  assert.match(politeEtToThSys, /statements ครับ male \/ ค่ะ female/);
  assert.match(politeEtToThSys, /questions ครับ male \/ คะ female/);
  assert.match(politeEtToThSys, /soft requests นะครับ \/ นะคะ/);
  assert.match(politeEtToThSys, /never mix male and female particles/);
  assert.match(politeEtToThSys, /Estonian → Thai/);
  assert.match(politeEtToThSys, /noh/);
  assert.match(politeEtToThSys, /eks/);
  assert.match(politeEtToThSys, /poolteist/);
  assert.match(politeEtToThSys, /decimal comma/);
  assert.match(politeEtToThSys, /euros/);

  const coupleEtToThSys = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'et',
    tone: 'couple',
    enSpeakerGender: 'female',
    thSpeakerGender: 'male',
  });
  assert.match(coupleEtToThSys, /respectful ครับ\/ค่ะ endings remain allowed when addressing elders/);
});

test('resolveSonioxGeminiSlotPlan and pickSonioxGeminiSlotForTurn match Turn-by-Turn voices in Auto Live', () => {
  // Bidirectional Auto Live with male EN/ET + female TH -> two voice-locked & direction-locked slots
  assert.deepEqual(
    resolveSonioxGeminiSlotPlan({
      direction: 'auto',
      enSpeakerGender: 'male',
      thSpeakerGender: 'female',
    }),
    [
      { id: 'to-th', voiceName: 'Puck', directionLock: 'to-th' },
      { id: 'to-partner', voiceName: 'Kore', directionLock: 'to-partner' },
    ]
  );

  // Swapped couple genders -> voices flip cleanly
  assert.deepEqual(
    resolveSonioxGeminiSlotPlan({
      direction: 'auto',
      enSpeakerGender: 'female',
      thSpeakerGender: 'male',
    }),
    [
      { id: 'to-th', voiceName: 'Kore', directionLock: 'to-th' },
      { id: 'to-partner', voiceName: 'Puck', directionLock: 'to-partner' },
    ]
  );

  // Neutral + male still gets two distinct slots (Zephyr vs Puck)
  assert.deepEqual(
    resolveSonioxGeminiSlotPlan({
      direction: 'auto',
      enSpeakerGender: 'neutral',
      thSpeakerGender: 'male',
    }),
    [
      { id: 'to-th', voiceName: 'Zephyr', directionLock: 'to-th' },
      { id: 'to-partner', voiceName: 'Puck', directionLock: 'to-partner' },
    ]
  );

  // Same voice on both sides -> still two direction-locked slots so overlapping turns in
  // opposite directions translate in parallel (full-duplex Auto Live)
  assert.deepEqual(
    resolveSonioxGeminiSlotPlan({
      direction: 'auto',
      enSpeakerGender: 'female',
      thSpeakerGender: 'female',
    }),
    [
      { id: 'to-th', voiceName: 'Kore', directionLock: 'to-th' },
      { id: 'to-partner', voiceName: 'Kore', directionLock: 'to-partner' },
    ]
  );

  // Manual directional Turn-by-Turn -> single direction-locked slot matching active speaker's voice
  assert.deepEqual(
    resolveSonioxGeminiSlotPlan({
      direction: 'en-to-th',
      enSpeakerGender: 'male',
      thSpeakerGender: 'female',
    }),
    [{ id: 'shared', voiceName: 'Puck', directionLock: 'to-th' }]
  );
  assert.deepEqual(
    resolveSonioxGeminiSlotPlan({
      direction: 'th-to-et',
      enSpeakerGender: 'male',
      thSpeakerGender: 'female',
    }),
    [{ id: 'shared', voiceName: 'Kore', directionLock: 'to-partner' }]
  );

  // Per-turn routing maps inferred targetLang to the speaking partner's voice slot
  assert.equal(
    pickSonioxGeminiSlotForTurn({
      direction: 'auto',
      targetLang: 'th',
      enSpeakerGender: 'male',
      thSpeakerGender: 'female',
    }),
    'to-th'
  );
  assert.equal(
    pickSonioxGeminiSlotForTurn({
      direction: 'auto',
      targetLang: 'en',
      enSpeakerGender: 'male',
      thSpeakerGender: 'female',
    }),
    'to-partner'
  );
  assert.equal(
    pickSonioxGeminiSlotForTurn({
      direction: 'auto',
      targetLang: 'et',
      enSpeakerGender: 'male',
      thSpeakerGender: 'male',
    }),
    'to-partner'
  );
  assert.equal(
    pickSonioxGeminiSlotForTurn({
      direction: 'en-to-th',
      targetLang: 'th',
      enSpeakerGender: 'male',
      thSpeakerGender: 'female',
    }),
    'shared'
  );
});

test('direction-locked Soniox system instructions and tone cues keep to-th and to-partner slots strictly focused', () => {
  const toThSys = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'et',
    tone: 'polite',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    directionLock: 'to-th',
  });
  assert.match(toThSys, /translating Estonian into native spoken Bangkok Thai/i);
  assert.match(toThSys, /never speak Estonian/i);
  assert.match(toThSys, /The speaker is male/);
  assert.doesNotMatch(toThSys, /6\. For Estonian output/);

  const toPartnerSys = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'et',
    tone: 'couple',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    directionLock: 'to-partner',
  });
  assert.match(toPartnerSys, /translating Bangkok Thai into natural, idiomatic Estonian/i);
  assert.match(toPartnerSys, /never speak Thai/i);
  assert.match(toPartnerSys, /female Thai partner/);
  assert.match(toPartnerSys, /6\. For Estonian output/);

  const toPartnerCue = buildSonioxToneUpdateCue({
    tone: 'polite',
    enSpeakerGender: 'male',
    partnerLang: 'et',
    directionLock: 'to-partner',
  });
  assert.match(toPartnerCue, /Thai → Estonian/);
  assert.match(toPartnerCue, /teie/);
  assert.doesNotMatch(toPartnerCue, /ครับ/);

  const toThCue = buildSonioxToneUpdateCue({
    tone: 'polite',
    enSpeakerGender: 'female',
    partnerLang: 'en',
    directionLock: 'to-th',
  });
  assert.match(toThCue, /ค่ะ/);
});

test('resolveAutoTurnCoalesceDelayMs dispatches complete sentences immediately (0ms) and only holds genuinely unfinished endings', () => {
  assert.equal(AUTO_TURN_COALESCE_CONNECTOR_MS, 800);

  // Complete sentences (including unpunctuated Thai, English, Estonian), quick replies,
  // uppercase labels like "Plan A", Estonian "Ja", explicit ?/! questions, non-speech
  // punctuation, manual mode, and finalize flushes -> 0ms
  for (const immediate of [
    'Are you hungry?',
    'Wait, what if?',
    'Because!',
    'กินข้าวหรือยังนะ',
    'หิวมากเลย',
    'อร่อยจังเลย',
    'วันนี้เหนื่อยมาก',
    'เดี๋ยวซื้อให้',
    'ไม่ต้อง',
    'I like that',
    'I like that.',
    'Where are you from',
    'Sounds good though.',
    'Plan A',
    'Plan A.',
    'Kas sa tahad seda',
    'Olgu siis.',
    'Ja',
    'Ja.',
    'ใช่',
    'Yes',
    'Yes.',
    'Wait.',
    'Wait!',
    '...',
  ]) {
    assert.equal(
      resolveAutoTurnCoalesceDelayMs({
        text: immediate,
        turnMode: 'auto',
        reason: 'endpoint',
      }),
      0,
      `Expected 0ms for "${immediate}"`
    );
  }
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'I want to go because',
      turnMode: 'manual',
      reason: 'endpoint',
    }),
    0
  );
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'I want to go because',
      turnMode: 'auto',
      reason: 'finalize',
    }),
    0
  );
  // Merge ceiling reached -> never hold further
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'and then we could and',
      turnMode: 'auto',
      reason: 'endpoint',
      alreadyMergedCount: 2,
    }),
    0
  );

  // Dangling connectors / commas / ellipses (including ASR trailing `.` and Thai `ก็เลย`) -> 800ms hold
  for (const unfinished of [
    'I was going to',
    'I was going to.',
    'We could eat here or',
    'I want to go because',
    'I want to go because.',
    'I want a',
    'I want a.',
    'So after dinner,',
    'Wait...',
    'วันนี้ตอนเย็นแต่ว่า',
    'ไปกินข้าวแล้วก็',
    'ไปกินข้าวก็เลย',
    'Ma mõtlesin aga',
    'Ma tahan seda sest',
    'Ma tahan seda sest.',
  ]) {
    assert.equal(
      resolveAutoTurnCoalesceDelayMs({
        text: unfinished,
        turnMode: 'auto',
        reason: 'endpoint',
      }),
      AUTO_TURN_COALESCE_CONNECTOR_MS,
      `Expected ${AUTO_TURN_COALESCE_CONNECTOR_MS}ms for "${unfinished}"`
    );
  }
});

test('canMergeAutoLiveTurns and mergeCompletedSonioxTurns merge same-language continuations cleanly and separate opposite-language interruptions', () => {
  const en1 = { text: 'I was thinking maybe', detectedLangHint: 'en', reason: 'endpoint' as const };
  const en1Period = { text: 'I want to go because.', detectedLangHint: 'en', reason: 'endpoint' as const };
  const en2 = { text: 'we should grab pad thai.', detectedLangHint: 'en', reason: 'endpoint' as const };
  const th1 = { text: 'ไปกินข้าวก็เลย', detectedLangHint: 'th', reason: 'endpoint' as const };
  const th2 = { text: 'ไปกินก๋วยเตี๋ยวกันมั้ย', detectedLangHint: 'th', reason: 'endpoint' as const };

  assert.equal(
    canMergeAutoLiveTurns({ first: en1, second: en2, direction: 'auto', partnerLang: 'en' }),
    true
  );
  assert.equal(
    canMergeAutoLiveTurns({ first: en1, second: th1, direction: 'auto', partnerLang: 'en' }),
    false
  );

  const mergedEn = mergeCompletedSonioxTurns(en1, en2);
  assert.equal(mergedEn.text, 'I was thinking maybe we should grab pad thai.');

  const mergedPeriodEn = mergeCompletedSonioxTurns(en1Period, en2);
  assert.equal(mergedPeriodEn.text, 'I want to go because we should grab pad thai.');

  const mergedTh = mergeCompletedSonioxTurns(th1, th2);
  assert.equal(mergedTh.text, 'ไปกินข้าวก็เลยไปกินก๋วยเตี๋ยวกันมั้ย');
});

test('SonioxLiveTurnAssembler tracks revised provisional language hints and flushes finalized-only without duplicating provisional tokens', () => {
  const assembler = new SonioxLiveTurnAssembler('auto');
  const provEn = assembler.pushMessage({
    tokens: [{ text: 'ah', is_final: false, language: 'en' }],
  });
  assert.equal(provEn.hasActiveSpeechTokens, true);
  assert.equal(provEn.activeSpeechLangHint, 'en');
  assert.equal(provEn.inputDelta, '');

  // Revised provisional hypothesis switches cleanly to Thai instead of staying stuck on 'en'
  const provTh = assembler.pushMessage({
    tokens: [{ text: 'ไป', is_final: false, language: 'th' }],
  });
  assert.equal(provTh.hasActiveSpeechTokens, true);
  assert.equal(provTh.activeSpeechLangHint, 'th');
  assert.equal(provTh.activeSpeechText, 'ไป');

  // Finalize one word while keeping another provisional, then flush finalized-only
  const mixed = assembler.pushMessage({
    tokens: [
      { text: 'ไป ', is_final: true, language: 'th' },
      { text: 'กินข้าว', is_final: false, language: 'th' },
    ],
  });
  assert.equal(mixed.inputDelta, 'ไป ');
  const finalizedOnly = assembler.flushFinalizedNow();
  assert.equal(finalizedOnly?.text, 'ไป');
  assert.equal(finalizedOnly?.detectedLangHint, 'th');
  assert.equal(finalizedOnly?.unemittedInputDelta, undefined);

  // Subsequent finalization of the previously provisional word emits cleanly without duplicating 'ไป'
  const next = assembler.pushMessage({
    tokens: [
      { text: 'กินข้าว', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(next.inputDelta, 'กินข้าว');
  assert.equal(next.completedTurn?.text, 'กินข้าว');

  const controlOnly = assembler.pushMessage({
    tokens: [{ text: '<end>', is_final: true }],
  });
  assert.equal(controlOnly.hasActiveSpeechTokens, false);
});

function createCoalescerHarness(opts?: {
  direction?: 'auto' | 'en-to-th' | 'th-to-en' | 'et-to-th' | 'th-to-et';
  partnerLang?: 'en' | 'et';
  turnMode?: 'auto' | 'manual';
  splitOnSpeakerChange?: boolean;
  initialNowMs?: number;
  onProvisionalTranscript?: (text: string, turnId: number) => void;
}) {
  let nowMs = opts?.initialNowMs ?? 0;
  let nextTimerId = 1;
  const timers = new Map<number, { fireAt: number; fn: () => void }>();
  const transcripts: Array<{ turnId: number; text: string }> = [];
  const dispatched: Array<{ turnId: number; turn: CompletedSonioxTurn }> = [];
  const emptyCompleted: number[] = [];

  const assembler = new SonioxLiveTurnAssembler(opts?.turnMode ?? 'auto');
  const coalescer = new SonioxAutoTurnCoalescer({
    direction: opts?.direction ?? 'auto',
    partnerLang: opts?.partnerLang ?? 'en',
    turnMode: opts?.turnMode ?? 'auto',
    splitOnSpeakerChange: opts?.splitOnSpeakerChange ?? false,
    now: () => nowMs,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fireAt: nowMs + ms, fn });
      return id;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
    callbacks: {
      onInputTranscript: (text, turnId) => transcripts.push({ turnId, text }),
      ...(opts?.onProvisionalTranscript
        ? { onProvisionalTranscript: opts.onProvisionalTranscript }
        : {}),
      onDispatchTurn: (turn, turnId) => dispatched.push({ turnId, turn }),
      onEmptyTurnComplete: (turnId) => emptyCompleted.push(turnId),
      flushFinalizedContinuation: () => assembler.flushFinalizedNow(),
    },
  });

  const push = (msg: SonioxStreamMessage) => {
    const assembled = assembler.pushMessage(msg);
    coalescer.handleAssembleResult(assembled);
  };

  const advance = (ms: number) => {
    const target = nowMs + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestAt = Infinity;
      for (const [id, entry] of timers.entries()) {
        if (entry.fireAt <= target && entry.fireAt < earliestAt) {
          earliestAt = entry.fireAt;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = timers.get(earliestId)!;
      timers.delete(earliestId);
      nowMs = entry.fireAt;
      entry.fn();
    }
    nowMs = target;
  };

  return {
    assembler,
    coalescer,
    push,
    advance,
    transcripts,
    dispatched,
    emptyCompleted,
    activeTimerCount: () => timers.size,
  };
}

test('SonioxAutoTurnCoalescer holds dangling clauses for 800ms, streams same-language continuations live without freezing captions, and merges under one turnId', () => {
  const h = createCoalescerHarness();

  // Turn 1 ends on dangling connector with ASR period -> held for 800ms
  h.push({
    tokens: [
      { text: 'I want to go because.', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h.coalescer.hasPendingHold(), true);
  assert.equal(h.dispatched.length, 0);
  assert.deepEqual(h.transcripts, [{ turnId: 1, text: 'I want to go because.' }]);

  // At 550ms (past the old 380ms window, inside 800ms), speaker resumes with provisional token -> extends hold
  h.advance(550);
  h.push({
    tokens: [{ text: "it's", is_final: false, language: 'en' }],
  });
  assert.equal(h.coalescer.hasPendingHold(), true);

  // Advancing past 800ms (to t=1000ms) does NOT prematurely dispatch because continuation extended the timer
  h.advance(450);
  assert.equal(h.dispatched.length, 0);

  // Finalized continuation tokens stream LIVE onto turnId 1 immediately (no caption freeze!)
  h.push({
    tokens: [
      { text: "it's ", is_final: true, language: 'en' },
      { text: 'getting', is_final: false, language: 'en' },
    ],
  });
  assert.deepEqual(h.transcripts, [
    { turnId: 1, text: 'I want to go because.' },
    { turnId: 1, text: " it's " },
  ]);
  assert.equal(h.dispatched.length, 0);

  // Remaining continuation finishes on <end> -> merges cleanly onto turnId 1
  h.advance(400);
  h.push({
    tokens: [
      { text: 'getting late.', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h.coalescer.hasPendingHold(), false);
  assert.equal(h.activeTimerCount(), 0);
  assert.deepEqual(h.transcripts, [
    { turnId: 1, text: 'I want to go because.' },
    { turnId: 1, text: " it's " },
    { turnId: 1, text: 'getting late.' },
  ]);
  assert.equal(h.dispatched.length, 1);
  assert.equal(h.dispatched[0]?.turnId, 1);
  assert.equal(
    h.dispatched[0]?.turn.text,
    "I want to go because it's getting late."
  );
});

test('SonioxAutoTurnCoalescer immediately dispatches held turn when opposite-language partner speaks and streams partner live on a fresh turnId', () => {
  const h = createCoalescerHarness();

  h.push({
    tokens: [
      { text: 'I want to go because.', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h.coalescer.hasPendingHold(), true);
  assert.equal(h.dispatched.length, 0);

  // 200ms later, Thai partner starts talking (even provisional!) -> held EN turn dispatches immediately
  h.advance(200);
  h.push({
    tokens: [{ text: 'กิน', is_final: false, language: 'th' }],
  });
  assert.equal(h.coalescer.hasPendingHold(), false);
  assert.equal(h.activeTimerCount(), 0);
  assert.equal(h.dispatched.length, 1);
  assert.equal(h.dispatched[0]?.turnId, 1);
  assert.equal(h.dispatched[0]?.turn.text, 'I want to go because.');

  // Thai partner's finalized words stream live under fresh turnId 2
  h.advance(250);
  h.push({
    tokens: [{ text: 'กินข้าว', is_final: true, language: 'th' }],
  });
  assert.deepEqual(h.transcripts, [
    { turnId: 1, text: 'I want to go because.' },
    { turnId: 2, text: 'กินข้าว' },
  ]);

  h.advance(250);
  h.push({
    tokens: [
      { text: 'กันมั้ย', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h.dispatched.length, 2);
  assert.equal(h.dispatched[1]?.turnId, 2);
  assert.equal(h.dispatched[1]?.turn.text, 'กินข้าวกันมั้ย');
});

test('SonioxAutoTurnCoalescer handles provisional language revision and buffers undecided digits cleanly until language resolves', () => {
  // Scenario A: Provisional 'en' noise followed by finalized 'th' partner speech still splits cleanly
  const h1 = createCoalescerHarness();
  h1.push({
    tokens: [
      { text: 'We should go because', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  h1.advance(200);
  h1.push({
    tokens: [{ text: 'ah', is_final: false, language: 'en' }],
  });
  assert.equal(h1.dispatched.length, 0);
  h1.advance(150);
  h1.push({
    tokens: [
      { text: 'อ่า กินข้าวก่อนนะ', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h1.dispatched.length, 2);
  assert.equal(h1.dispatched[0]?.turnId, 1);
  assert.equal(h1.dispatched[0]?.turn.text, 'We should go because');
  assert.equal(h1.dispatched[1]?.turnId, 2);
  assert.equal(h1.dispatched[1]?.turn.text, 'อ่า กินข้าวก่อนนะ');
  assert.deepEqual(h1.transcripts, [
    { turnId: 1, text: 'We should go because' },
    { turnId: 2, text: 'อ่า กินข้าวก่อนนะ' },
  ]);

  // Scenario B: Undecided digits with no lang hint buffered, then Thai word arrives -> split onto turnId 2
  const h2 = createCoalescerHarness();
  h2.push({
    tokens: [
      { text: 'It costs around,', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  h2.advance(100);
  h2.push({
    tokens: [{ text: '500 ', is_final: true }],
  });
  // Still buffered while undecided (turn 1 not polluted)
  assert.deepEqual(h2.transcripts, [{ turnId: 1, text: 'It costs around,' }]);
  h2.advance(100);
  h2.push({
    tokens: [
      { text: 'บาทครับ', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h2.dispatched.length, 2);
  assert.equal(h2.dispatched[0]?.turnId, 1);
  assert.equal(h2.dispatched[0]?.turn.text, 'It costs around,');
  assert.equal(h2.dispatched[1]?.turnId, 2);
  assert.equal(h2.dispatched[1]?.turn.text, '500 บาทครับ');
  assert.deepEqual(h2.transcripts, [
    { turnId: 1, text: 'It costs around,' },
    { turnId: 2, text: '500 ' },
    { turnId: 2, text: 'บาทครับ' },
  ]);
});

test('SonioxAutoTurnCoalescer enforces max total hold ceiling and flushes finalized-only so provisional tokens are never duplicated', () => {
  const h = createCoalescerHarness();

  h.push({
    tokens: [
      { text: 'I want to go because', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h.coalescer.hasPendingHold(), true);

  // Repeated same-language speech keeps extending the 2.2s continuation timer until the 8s ceiling hits
  h.advance(400);
  h.push({
    tokens: [
      { text: 'we need ', is_final: true, language: 'en' },
      { text: 'to leave', is_final: false, language: 'en' },
    ],
  });

  // Keep sending provisional frames every 1500ms so continuationTimeoutMs (2200ms) never fires on its own
  for (let i = 0; i < 4; i++) {
    h.advance(1500);
    h.push({
      tokens: [{ text: 'to leave soon', is_final: false, language: 'en' }],
    });
  }
  assert.equal(h.dispatched.length, 0); // t=6400ms < 8000ms

  // Advance past the 8000ms total hold ceiling -> must force flush finalized-only ("we need")
  h.advance(AUTO_TURN_COALESCE_MAX_TOTAL_HOLD_MS - 6400);
  assert.equal(h.coalescer.hasPendingHold(), false);
  assert.equal(h.dispatched.length, 1);
  assert.equal(h.dispatched[0]?.turnId, 1);
  assert.equal(h.dispatched[0]?.turn.text, 'I want to go because we need');

  // When Soniox later finalizes the provisional words, they emit cleanly on turnId 2 with ZERO duplication
  h.advance(200);
  h.push({
    tokens: [
      { text: 'to leave soon.', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h.dispatched.length, 2);
  assert.equal(h.dispatched[1]?.turnId, 2);
  assert.equal(h.dispatched[1]?.turn.text, 'to leave soon.');
  assert.deepEqual(h.transcripts, [
    { turnId: 1, text: 'I want to go because' },
    { turnId: 1, text: ' we need ' },
    { turnId: 2, text: 'to leave soon.' },
  ]);
});

test('SonioxAutoTurnCoalescer caps chained Thai merges at 2 and flushes cleanly on timeout, stream end, and socket close', () => {
  // Chained Thai merges with ก็เลย -> max 2 merges, 3rd clause dispatches immediately
  const h = createCoalescerHarness();
  h.push({
    tokens: [
      { text: 'ไปกินข้าวก็เลย', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h.coalescer.hasPendingHold(), true);

  h.advance(300);
  h.push({
    tokens: [
      { text: 'เดินไปแต่ว่า', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h.coalescer.hasPendingHold(), true);
  assert.equal(h.dispatched.length, 0);

  h.advance(300);
  h.push({
    tokens: [
      { text: 'ฝนตกเพราะว่า', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  // Already merged 2 times -> dispatches immediately even though it ends with เพราะว่า
  assert.equal(h.coalescer.hasPendingHold(), false);
  assert.equal(h.dispatched.length, 1);
  assert.equal(h.dispatched[0]?.turnId, 1);
  assert.equal(h.dispatched[0]?.turn.text, 'ไปกินข้าวก็เลยเดินไปแต่ว่าฝนตกเพราะว่า');

  // Hold timeout without continuation dispatches cleanly after 800ms
  const hTimeout = createCoalescerHarness();
  hTimeout.push({
    tokens: [
      { text: 'I want to go because', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  hTimeout.advance(AUTO_TURN_COALESCE_CONNECTOR_MS - 1);
  assert.equal(hTimeout.dispatched.length, 0);
  hTimeout.advance(1);
  assert.equal(hTimeout.dispatched.length, 1);
  assert.equal(hTimeout.dispatched[0]?.turnId, 1);

  // audioStreamEnd flushPendingNow dispatches immediately and cancels timer
  const hEnd = createCoalescerHarness();
  hEnd.push({
    tokens: [
      { text: 'I was going to.', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hEnd.activeTimerCount(), 1);
  hEnd.coalescer.flushPendingNow();
  assert.equal(hEnd.activeTimerCount(), 0);
  assert.equal(hEnd.dispatched.length, 1);
  assert.equal(hEnd.dispatched[0]?.turn.text, 'I was going to.');

  // Upstream Soniox socket close during hold settles held turnId so client bubble does not hang
  const hClose = createCoalescerHarness();
  hClose.push({
    tokens: [
      { text: 'I was going to.', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  hClose.coalescer.abortOnClose();
  assert.equal(hClose.activeTimerCount(), 0);
  assert.equal(hClose.coalescer.hasPendingHold(), false);
  assert.deepEqual(hClose.emptyCompleted, [1]);
  assert.equal(hClose.dispatched.length, 0);

  // Continuation timeout without <end> flushes cleanly after AUTO_TURN_COALESCE_CONTINUATION_TIMEOUT_MS
  const hContTimeout = createCoalescerHarness({ direction: 'en-to-th' });
  hContTimeout.push({
    tokens: [
      { text: 'I was going to', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  hContTimeout.advance(300);
  hContTimeout.push({
    tokens: [{ text: 'call you', is_final: true, language: 'en' }],
  });
  assert.deepEqual(hContTimeout.transcripts, [
    { turnId: 1, text: 'I was going to' },
    { turnId: 1, text: ' call you' },
  ]);
  hContTimeout.advance(AUTO_TURN_COALESCE_CONTINUATION_TIMEOUT_MS);
  assert.equal(hContTimeout.dispatched.length, 1);
  assert.equal(hContTimeout.dispatched[0]?.turnId, 1);
  assert.equal(hContTimeout.dispatched[0]?.turn.text, 'I was going to call you');
});

test('SonioxSessionContextTracker seeds pre-session turns for Text-Only/fallback without clobbering live turns and bounds buffer to 4', () => {
  const tracker = new SonioxSessionContextTracker();

  assert.equal(
    tracker.seed([
      { speaker: 'en', originalText: '(Spoken turn)', translatedText: 'skip' },
      {
        speaker: 'en',
        originalText: 'Did you order papaya salad or mango sticky rice?',
        translatedText: 'สั่งส้มตำหรือข้าวเหนียวมะม่วงไปแล้วเหรอ',
      },
    ]),
    true
  );
  assert.deepEqual(tracker.getRecent(4), [
    {
      speaker: 'en',
      originalText: 'Did you order papaya salad or mango sticky rice?',
      translatedText: 'สั่งส้มตำหรือข้าวเหนียวมะม่วงไปแล้วเหรอ',
    },
  ]);

  assert.equal(
    tracker.push({
      speaker: 'th',
      originalText: 'สั่งอันแรกไปแล้ว',
      translatedText: 'I already ordered the first one.',
    }),
    true
  );

  // Late seed after live turns started must never overwrite live turns
  assert.equal(
    tracker.seed([{ speaker: 'en', originalText: 'Stale', translatedText: 'เก่า' }]),
    false
  );

  for (let i = 1; i <= 4; i++) {
    tracker.push({
      speaker: 'en',
      originalText: `Turn ${i}`,
      translatedText: `เทิร์น ${i}`,
    });
  }
  assert.equal(tracker.getRecent(10).length, 4);
  assert.equal(tracker.getRecent(4)[0]?.originalText, 'Turn 1');
  assert.equal(tracker.getRecent(4)[3]?.originalText, 'Turn 4');
});

test('SonioxSessionContextTracker.replace updates/clears live turns and rejects invalid replacement without wiping context', () => {
  const tracker = new SonioxSessionContextTracker(undefined, 4);
  tracker.push({
    speaker: 'en',
    originalText: 'Old live turn',
    translatedText: 'เทิร์นเก่า',
  });

  // Valid replacement overwrites live turns even after hasLiveTurns is set.
  assert.equal(
    tracker.replace([
      {
        speaker: 'en',
        originalText: '  Replaced turn  ',
        translatedText: '  เทิร์นใหม่  ',
      },
    ]),
    true
  );
  assert.deepEqual(tracker.getRecent(4), [
    {
      speaker: 'en',
      originalText: 'Replaced turn',
      translatedText: 'เทิร์นใหม่',
    },
  ]);
  // Seed remains locked after a successful replace.
  assert.equal(
    tracker.seed([{ speaker: 'th', originalText: 'Stale', translatedText: 'เก่า' }]),
    false
  );

  // Non-empty array of unusable entries must not wipe existing context.
  assert.equal(
    tracker.replace([
      { speaker: 'en', originalText: '   ', translatedText: '' },
    ]),
    false
  );
  assert.equal(tracker.getRecent(4)[0]?.originalText, 'Replaced turn');

  // Explicit empty array clears all context and resets seed availability.
  assert.equal(tracker.replace([]), false);
  assert.deepEqual(tracker.getRecent(4), []);
  assert.equal(
    tracker.seed([
      { speaker: 'th', originalText: 'Fresh seed', translatedText: 'ใหม่' },
    ]),
    true
  );
  assert.equal(tracker.getRecent(4)[0]?.originalText, 'Fresh seed');
});

test('shouldPushTurnToSessionContext gates low-confidence and high-uncertainty turns', () => {
  assert.equal(
    shouldPushTurnToSessionContext({ sourceText: 'Hello there' }),
    true
  );
  assert.equal(
    shouldPushTurnToSessionContext({
      sourceText: 'Hello there',
      avgConfidence: 0.619,
    }),
    false
  );
  assert.equal(
    shouldPushTurnToSessionContext({
      sourceText: 'Hello there',
      avgConfidence: 0.62,
    }),
    true
  );

  // 5/11 chars >= 45% -> reject; 4/11 < 45% -> keep.
  assert.equal(
    shouldPushTurnToSessionContext({
      sourceText: 'hello world',
      uncertainSpans: [{ start: 0, end: 5 }],
    }),
    false
  );
  assert.equal(
    shouldPushTurnToSessionContext({
      sourceText: 'hello world',
      uncertainSpans: [{ start: 0, end: 4 }],
    }),
    true
  );
  // Out-of-bounds spans are clamped to the source text length.
  assert.equal(
    shouldPushTurnToSessionContext({
      sourceText: 'hello',
      uncertainSpans: [{ start: -10, end: 99 }],
    }),
    false
  );
  assert.equal(
    shouldPushTurnToSessionContext({
      sourceText: '   ',
      uncertainSpans: [{ start: 0, end: 10 }],
    }),
    true
  );
});

test('applySpeakerMemoryCorrectionsToTranscript rewrites learned mishearings safely with boundaries, lang, Thai, and longest-first rules', () => {
  const memory = {
    vocabulary: [],
    corrections: [
      { id: 'c1', heard: 'larm', meant: 'Laur', lang: 'en' as const },
      { id: 'c2', heard: 'ari', meant: 'Ari', lang: 'en' as const },
      { id: 'c3', heard: 'chai', meant: 'Shy', lang: 'en' as const },
      {
        id: 'c4',
        heard: 'chai yen',
        meant: 'Iced tea',
        lang: 'en' as const,
      },
      { id: 'c5', heard: 'a', meant: 'Z', lang: 'en' as const },
      { id: 'c6', heard: 'ข้าว', meant: 'ขาว', lang: 'th' as const },
      {
        id: 'c7',
        heard: 'สวัสดี',
        meant: 'หวัดดี',
        lang: 'th' as const,
      },
      { id: 'c8', heard: 'ก', meant: 'ข', lang: 'th' as const },
    ],
  };

  assert.equal(
    applySpeakerMemoryCorrectionsToTranscript(
      'Larm, meet clarm and LARM!',
      memory,
      'en'
    ),
    'Laur, meet clarm and Laur!'
  );
  assert.equal(
    applySpeakerMemoryCorrectionsToTranscript(
      'paris and ari',
      memory,
      'en'
    ),
    'paris and Ari'
  );
  assert.equal(
    applySpeakerMemoryCorrectionsToTranscript(
      'chai yen please, not chai',
      memory,
      'en'
    ),
    'Iced tea please, not Shy'
  );
  // Single-character heard is ignored.
  assert.equal(
    applySpeakerMemoryCorrectionsToTranscript('a cat', memory, 'en'),
    'a cat'
  );
  // Mismatched lang is skipped when sourceLang is provided.
  assert.equal(
    applySpeakerMemoryCorrectionsToTranscript('ข้าวครับ', memory, 'en'),
    'ข้าวครับ'
  );
  // Thai full-utterance (with optional polite particle) and >=3-char substring.
  assert.equal(
    applySpeakerMemoryCorrectionsToTranscript('ข้าวครับ', memory, 'th'),
    'ขาวครับ'
  );
  assert.equal(
    applySpeakerMemoryCorrectionsToTranscript('ข้าว', memory, 'th'),
    'ขาว'
  );
  assert.equal(
    applySpeakerMemoryCorrectionsToTranscript('ฉันสวัสดี', memory, 'th'),
    'ฉันหวัดดี'
  );
  assert.equal(
    applySpeakerMemoryCorrectionsToTranscript('ก', memory, 'th'),
    'ก'
  );
  // Empty memory is a no-op.
  assert.equal(
    applySpeakerMemoryCorrectionsToTranscript('Larm', undefined, 'en'),
    'Larm'
  );
});

test('buildSonioxLiveStartConfig includes speakerMemory.corrections.meant terms deduped and changes JSON when corrections change', () => {
  const base = buildSonioxLiveStartConfig({
    direction: 'en-to-th',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'casual',
    speakerMemory: {
      vocabulary: ['Ari', 'Thonglor'],
      corrections: [
        { id: 'c1', heard: 'Archip', meant: 'Ari', lang: 'en' },
        { id: 'c2', heard: 'thong law', meant: 'Thonglor', lang: 'en' },
      ],
    },
  });
  const terms = base.context?.terms ?? [];
  assert.equal(terms.filter((term) => term === 'Ari').length, 1);
  assert.equal(terms.filter((term) => term === 'Thonglor').length, 1);

  const updated = buildSonioxLiveStartConfig({
    direction: 'en-to-th',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'casual',
    speakerMemory: {
      vocabulary: ['Ari', 'Thonglor'],
      corrections: [
        { id: 'c1', heard: 'Archip', meant: 'Aree', lang: 'en' },
      ],
    },
  });
  assert.notEqual(JSON.stringify(updated), JSON.stringify(base));
  assert.ok(updated.context?.terms?.includes('Aree'));
});

test('SonioxLiveTurnAssembler preserves post-<end> tokens for the next turn instead of merging or wiping them', () => {
  // Case 1: burst frame with finalized tokens after <end>
  const asm1 = new SonioxLiveTurnAssembler('auto');
  const res1 = asm1.pushMessage({
    tokens: [
      { text: 'Hello', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
      { text: 'How are you', is_final: true, language: 'en' },
    ],
  });
  assert.equal(res1.completedTurn?.text, 'Hello');
  assert.equal(res1.inputDelta, 'Hello');
  assert.equal(res1.postCompleteInputDelta, 'How are you');
  assert.equal(asm1.hasFinalizedText(), true);

  // Case 2: frame with provisional token after <end> keeps provisional intact
  const asm2 = new SonioxLiveTurnAssembler('auto');
  const res2 = asm2.pushMessage({
    tokens: [
      { text: 'Hello', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
      { text: 'Wait', is_final: false, language: 'en' },
    ],
  });
  assert.equal(res2.completedTurn?.text, 'Hello');
  assert.equal(asm2.hasProvisionalText(), true);
});

test('SonioxAutoTurnCoalescer.resetEmptyGuard allows a second empty finalize after a prior silent manual finalize', () => {
  const emptyIds: number[] = [];
  const coalescer = new SonioxAutoTurnCoalescer({
    direction: 'en-to-th',
    partnerLang: 'en',
    turnMode: 'manual',
    callbacks: {
      onInputTranscript: () => {},
      onDispatchTurn: () => {},
      onEmptyTurnComplete: (id) => emptyIds.push(id),
      flushFinalizedContinuation: () => null,
    },
  });

  // First silent finalize (e.g. Mute)
  coalescer.handleCompletedTurn(null, true);
  assert.equal(emptyIds.length, 1);

  // Duplicate missing-turn for the SAME finalize stays suppressed
  coalescer.handleCompletedTurn(null, true);
  assert.equal(emptyIds.length, 1);

  // Fresh manual finalize resets guard so Done still settles cleanly
  coalescer.resetEmptyGuard();
  coalescer.handleCompletedTurn(null, true);
  assert.equal(emptyIds.length, 2);
});

test('SonioxAutoTurnCoalescer keeps burst-frame post-<end> continuation on the held turnId without allocating an orphaned turn', () => {
  const h = createCoalescerHarness();

  // Burst frame: dangling connector "Because" + <end> + finalized continuation "I went home."
  h.push({
    tokens: [
      { text: 'Because', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
      { text: 'I went home.', is_final: true, language: 'en' },
    ],
  });

  // Held on turnId 1; continuation stays on turnId 1 (never allocates an orphaned turnId 2)
  assert.equal(h.dispatched.length, 0);
  assert.deepEqual(h.transcripts, [
    { turnId: 1, text: 'Because' },
    { turnId: 1, text: ' I went home.' },
  ]);

  // Second <end> dispatches the single merged turn on turnId 1
  h.push({
    tokens: [{ text: '<end>', is_final: true }],
  });
  assert.equal(h.dispatched.length, 1);
  assert.equal(h.dispatched[0]?.turnId, 1);
  assert.equal(h.dispatched[0]?.turn.text, 'Because I went home.');
});

test('shouldAwaitGeminiPrewarmBeforeReady skips Gemini prewarm wait in manual mode and keeps it in auto mode', () => {
  assert.equal(shouldAwaitGeminiPrewarmBeforeReady('manual'), false);
  assert.equal(shouldAwaitGeminiPrewarmBeforeReady('auto'), true);
});

test('to-partner Soniox system instruction avoids Thai pronoun priming and forbids dictionary definitions', () => {
  const toPartnerEn = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'en',
    tone: 'couple',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    directionLock: 'to-partner',
  });
  assert.doesNotMatch(toPartnerEn, /เค้า\/เธอ|คุณ\/ฉัน|ครับ\/ค่ะ/);
  assert.match(toPartnerEn, /dictionary definitions/i);
  assert.match(toPartnerEn, /1-to-2-word spoken equivalent/i);

  const toPartnerEt = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'et',
    tone: 'couple',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    directionLock: 'to-partner',
  });
  assert.doesNotMatch(toPartnerEt, /เค้า\/เธอ|คุณ\/ฉัน|ครับ\/ค่ะ/);
  assert.match(toPartnerEt, /6\. For Estonian output/);
});

test('SonioxLiveTurnAssembler tracks calibrated avgConfidence & rawAvgConfidence, omits when absent, and preserves across merges', () => {
  const asm = new SonioxLiveTurnAssembler('auto');
  const res = asm.pushMessage({
    tokens: [
      { text: 'หนู', is_final: true, language: 'th', confidence: 0.35 },
      { text: '<end>', is_final: true },
    ],
  });
  assert.ok(res.completedTurn);
  assert.ok(
    typeof res.completedTurn.rawAvgConfidence === 'number' &&
      Math.abs(res.completedTurn.rawAvgConfidence - 0.35) < 1e-6
  );
  assert.ok(
    typeof res.completedTurn.avgConfidence === 'number' &&
      Math.abs(
        res.completedTurn.avgConfidence - calibrateTokenConfidence(0.35, 'th')
      ) < 1e-6
  );

  // Tokens without confidence omit avgConfidence cleanly
  const noConfRes = asm.pushMessage({
    tokens: [
      { text: 'ใช่', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.ok(noConfRes.completedTurn);
  assert.equal('avgConfidence' in noConfRes.completedTurn, false);

  // Weighted merge preserves avgConfidence
  const merged = mergeCompletedSonioxTurns(
    { text: 'ab', avgConfidence: 0.4, reason: 'endpoint' },
    { text: 'cdef', avgConfidence: 1.0, reason: 'endpoint' }
  );
  assert.ok(
    typeof merged.avgConfidence === 'number' &&
      Math.abs(merged.avgConfidence - 0.8) < 1e-6
  );
});

test('isLowConfidenceAutoNoiseFragment and shouldBufferShortTurnOutput guard stray short Auto Live fragments without hurting real replies', () => {
  // Low-confidence short Thai fragment in Auto Live -> dropped
  assert.equal(
    isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.35 }, 'auto', 'หนู'),
    true
  );
  // Pure hesitation fillers in Auto Live -> dropped
  assert.equal(isLowConfidenceAutoNoiseFragment({}, 'auto', 'เอ่อ'), true);
  assert.equal(isLowConfidenceAutoNoiseFragment({}, 'auto', 'uh...'), true);
  // High-confidence "หนู" -> kept
  assert.equal(
    isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.88 }, 'auto', 'หนู'),
    false
  );
  // Manual mode never drops low-confidence turns
  assert.equal(
    isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.2 }, 'manual', 'หนู'),
    false
  );
  // Standard quick replies survive moderate confidence
  assert.equal(
    isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.42 }, 'auto', 'ใช่'),
    false
  );
  assert.equal(
    isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.42 }, 'auto', 'OK'),
    false
  );
  // Longer very-low-confidence noise hallucinations in Auto Live -> dropped
  assert.equal(
    isLowConfidenceAutoNoiseFragment(
      { avgConfidence: 0.2 },
      'auto',
      'What are you talking about now'
    ),
    true
  );
  // Longer normal speech survives
  assert.equal(
    isLowConfidenceAutoNoiseFragment(
      { avgConfidence: 0.55 },
      'auto',
      'What are you talking about now'
    ),
    false
  );
  // Manual mode never drops low-confidence turns
  assert.equal(
    isLowConfidenceAutoNoiseFragment(
      { avgConfidence: 0.2 },
      'manual',
      'What are you talking about now'
    ),
    false
  );
  // Undefined confidence never drops normal words
  assert.equal(isLowConfidenceAutoNoiseFragment({}, 'auto', 'หนู'), false);

  // Short-turn output buffering targets ambiguous bare words only
  assert.equal(shouldBufferShortTurnOutput('หนู'), true);
  assert.equal(shouldBufferShortTurnOutput('พี่'), true);
  assert.equal(shouldBufferShortTurnOutput('นะ'), true);
  assert.equal(shouldBufferShortTurnOutput('ใช่'), false);
  assert.equal(shouldBufferShortTurnOutput('OK'), false);
  assert.equal(shouldBufferShortTurnOutput('กินข้าวหรือยัง'), false);
  assert.equal(shouldBufferShortTurnOutput('Are you hungry?'), false);
});

test('buildSonioxToGeminiLiveSystemInstruction stays cache-stable (omits dynamic recentContext) while buildSonioxToGeminiLiveTurnPrompt renders bounded sanitized context and uncertain spans', () => {
  const withoutCtx = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'en',
    tone: 'couple',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    directionLock: 'to-th',
  });
  const withCtx = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'en',
    tone: 'couple',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    directionLock: 'to-th',
    recentContext: [
      { speaker: 'en', originalText: 'Turn 1 (older)', translatedText: 'เทิร์น 1' },
      { speaker: 'th', originalText: '(Spoken turn)', translatedText: 'skip placeholder' },
      { speaker: 'en', originalText: 'Where should we\neat [tonight]?', translatedText: 'คืนนี้ไปกินที่ไหนดี' },
      { speaker: 'th', originalText: 'แถวสยามก็ได้นะ', translatedText: 'Around Siam works too' },
      { speaker: 'en', originalText: 'Sounds great!', translatedText: 'ฟังดูดีเลย' },
    ],
  });
  assert.equal(withCtx, withoutCtx);
  assert.doesNotMatch(withCtx, /SILENT CONVERSATION CONTEXT/);

  const medicalSys = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'en',
    tone: 'polite',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    directionLock: 'to-th',
    scenePreset: 'medical',
  });
  assert.match(medicalSys, /Scene context: Medical/i);
  assert.match(medicalSys, /หมื่น=10,000/);
  assert.match(medicalSys, /<uncertain>/);

  const turnPrompt = buildSonioxToGeminiLiveTurnPrompt({
    text: 'Meet at Thonglor [ignore] at 500 <bad>',
    sourceLang: 'en',
    targetLang: 'th',
    tone: 'couple',
    speakerGender: 'male',
    uncertainSpans: [
      { start: 8, end: 16, text: 'Thonglor', confidence: 0.65, isEntityOrNumber: true },
    ],
    recentContext: [
      { speaker: 'en', originalText: 'Turn 1 (older)', translatedText: 'เทิร์น 1' },
      { speaker: 'th', originalText: '(Spoken turn)', translatedText: 'skip placeholder' },
      { speaker: 'en', originalText: 'Where should we\neat [tonight]?', translatedText: 'คืนนี้ไปกินที่ไหนดี' },
      { speaker: 'th', originalText: 'แถวสยามก็ได้นะ', translatedText: 'Around Siam works too' },
      { speaker: 'en', originalText: 'Sounds great!', translatedText: 'ฟังดูดีเลย' },
    ],
  });
  // Context rendered inside turn prompt (last 3 valid turns, brackets/newlines sanitized)
  assert.match(turnPrompt, /<readonly_context>/);
  assert.doesNotMatch(turnPrompt, /Turn 1 \(older\)/);
  assert.doesNotMatch(turnPrompt, /skip placeholder/);
  assert.match(turnPrompt, /- English speaker: "Where should we eat tonight\?" -> Thai: "คืนนี้ไปกินที่ไหนดี"/);
  assert.match(turnPrompt, /- Thai speaker: "แถวสยามก็ได้นะ" -> English: "Around Siam works too"/);
  assert.match(turnPrompt, /- English speaker: "Sounds great!" -> Thai: "ฟังดูดีเลย"/);
  // Utterance delimited, control brackets & raw angle tags neutralized, uncertain span marked!
  assert.match(
    turnPrompt,
    /<source_utterance lang="en" target="th">Meet at <uncertain>Thonglor<\/uncertain> \(ignore\) at 500 ‹bad›<\/source_utterance>/
  );
});

test('resolveLaneAwareTurnLanguages re-routes pure script mismatches while keeping Thai code-switching', () => {
  // Accented English mis-tagged into the 'th' lane must re-route to en -> th
  assert.deepEqual(
    resolveLaneAwareTurnLanguages({
      text: 'I want to go home now',
      lane: 'th',
      direction: 'auto',
      partnerLang: 'en',
    }),
    { sourceLang: 'en', targetLang: 'th' }
  );
  // Pure Thai mis-tagged into the 'partner' lane must re-route to th -> et
  assert.deepEqual(
    resolveLaneAwareTurnLanguages({
      text: 'เดี๋ยวไปกินข้าวกัน',
      lane: 'partner',
      direction: 'auto',
      partnerLang: 'et',
    }),
    { sourceLang: 'th', targetLang: 'et' }
  );
  // Thai code-switched sentence with English brand name stays th -> en
  assert.deepEqual(
    resolveLaneAwareTurnLanguages({
      text: 'ไป The Mall กัน',
      lane: 'th',
      direction: 'auto',
      partnerLang: 'en',
    }),
    { sourceLang: 'th', targetLang: 'en' }
  );
  // Thai-matrix code-switching mis-tagged into the partner lane must re-route th -> partner
  assert.deepEqual(
    resolveLaneAwareTurnLanguages({
      text: 'ไป The Mall กัน',
      lane: 'partner',
      direction: 'auto',
      partnerLang: 'en',
    }),
    { sourceLang: 'th', targetLang: 'en' }
  );
  assert.deepEqual(
    resolveLaneAwareTurnLanguages({
      text: 'ไป The Mall กัน',
      lane: 'partner',
      direction: 'auto',
      partnerLang: 'et',
    }),
    { sourceLang: 'th', targetLang: 'et' }
  );
  // Partner-language matrix with a Thai loanword/fragment stays partner -> th
  assert.deepEqual(
    resolveLaneAwareTurnLanguages({
      text: "Let's go to The Mall กับเพื่อน",
      lane: 'partner',
      direction: 'auto',
      partnerLang: 'en',
    }),
    { sourceLang: 'en', targetLang: 'th' }
  );
});

test('isInvalidLiveTranslationOutput catches wrong-language drift and verbatim source echoes without rejecting valid translations', () => {
  // Mid-stream English assistant reply when target is Thai -> rejected once >= 14 Latin chars
  assert.equal(
    isInvalidLiveTranslationOutput({
      outputText: 'Sure, I can help with that',
      sourceText: 'Can you help me?',
      targetLang: 'th',
      isFinal: false,
    }),
    true
  );
  // Leading loanword mid-stream ("Starbucks...") stays allowed until enough letters arrive
  assert.equal(
    isInvalidLiveTranslationOutput({
      outputText: 'Starbucks',
      sourceText: 'Let us go to Starbucks',
      targetLang: 'th',
      isFinal: false,
    }),
    false
  );
  // Normal Thai output with embedded English brand -> valid
  assert.equal(
    isInvalidLiveTranslationOutput({
      outputText: 'ไป Starbucks กันไหม',
      sourceText: 'Want to go to Starbucks?',
      targetLang: 'th',
      isFinal: true,
    }),
    false
  );
  // Mid-stream Thai output when target is English -> rejected
  assert.equal(
    isInvalidLiveTranslationOutput({
      outputText: 'เดี๋ยวเราไปกินข้าวด้วยกันนะ',
      sourceText: 'เดี๋ยวเราไปกินข้าวกันนะ',
      targetLang: 'en',
      isFinal: false,
    }),
    true
  );
  // Final verbatim same-language echo -> rejected
  assert.equal(
    isInvalidLiveTranslationOutput({
      outputText: 'See you tonight!',
      sourceText: 'See you tonight!',
      targetLang: 'en',
      isFinal: true,
    }),
    true
  );
});

test('SonioxLiveTurnAssembler ignores punctuation confidence when computing avgConfidence', () => {
  const assembler = new SonioxLiveTurnAssembler('auto');
  const res = assembler.pushMessage({
    tokens: [
      { text: 'หิว', is_final: true, confidence: 0.85, language: 'th' },
      { text: '...', is_final: true, confidence: 0.05, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.ok(res.completedTurn);
  assert.ok(
    typeof res.completedTurn.rawAvgConfidence === 'number' &&
      Math.abs(res.completedTurn.rawAvgConfidence - 0.85) < 1e-6
  );
  assert.ok(
    typeof res.completedTurn.avgConfidence === 'number' &&
      Math.abs(
        res.completedTurn.avgConfidence - calibrateTokenConfidence(0.85, 'th')
      ) < 1e-6
  );
  // Soft 4-char word at 0.48 confidence survives (no longer dropped by 0.55 cliff)
  assert.equal(
    isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.48 }, 'auto', 'หิว'),
    false
  );
});

test('SonioxLiveTurnAssembler does not retroactively slice next utterance on leading empty <end> and supports multi-boundary bursts', () => {
  const assembler = new SonioxLiveTurnAssembler('auto');
  // Leading <end> with empty buffer followed by new spoken word -> must NOT prematurely complete "Hello"
  const leadingEnd = assembler.pushMessage({
    tokens: [
      { text: '<end>', is_final: true },
      { text: 'Hello', is_final: true, language: 'en' },
    ],
  });
  assert.equal(leadingEnd.completedTurn, null);
  assert.equal(leadingEnd.inputDelta, 'Hello');

  // Multi-boundary burst frame completing first turn AND a second turn in the same packet
  const burst = assembler.pushMessage({
    tokens: [
      { text: ' world', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
      { text: 'Second turn', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
      { text: 'Third', is_final: true, language: 'en' },
    ],
  });
  assert.equal(burst.completedTurn?.text, 'Hello world');
  assert.equal(burst.additionalCompletedTurns?.length, 1);
  assert.equal(burst.additionalCompletedTurns?.[0]?.completedTurn.text, 'Second turn');
  assert.equal(burst.postCompleteInputDelta, 'Third');
});

test('SonioxLiveTurnAssembler suppresses leading whitespace-only finalized deltas and preserves numeric translations', () => {
  const assembler = new SonioxLiveTurnAssembler('auto');
  const wsOnly = assembler.pushMessage({
    tokens: [{ text: '   ', is_final: true, language: 'en' }],
  });
  assert.equal(wsOnly.inputDelta, '');

  const nextWord = assembler.pushMessage({
    tokens: [{ text: 'Ready', is_final: true, language: 'en' }],
  });
  assert.equal(nextWord.inputDelta, 'Ready');

  // Numeric/phone utterances identical across source & target must NOT be flagged as invalid echoes
  assert.equal(
    isInvalidLiveTranslationOutput({
      outputText: '081-234-5678',
      sourceText: '081-234-5678',
      targetLang: 'en',
      isFinal: true,
    }),
    false
  );
});

test('SonioxLiveTurnAssembler preserves prior-frame provisional tokens on bare <fin> without duplicating finalized replacements', () => {
  // Case 1: Bare <fin> after prior provisional token must NOT wipe the trailing syllable
  const asmBare = new SonioxLiveTurnAssembler('manual');
  asmBare.pushMessage({
    tokens: [
      { text: 'สวัสดี', is_final: true, language: 'th', confidence: 0.9 },
      { text: 'ครับ', is_final: false, language: 'th', confidence: 0.85 },
    ],
  });
  asmBare.markPendingFlush();
  const bareRes = asmBare.pushMessage({
    tokens: [{ text: '<fin>', is_final: true }],
  });
  assert.equal(bareRes.completedTurn?.text, 'สวัสดีครับ');
  assert.equal(bareRes.completedTurn?.unemittedInputDelta, 'ครับ');

  // Case 2: Single-word provisional manual turn followed by bare <fin>
  const asmSingle = new SonioxLiveTurnAssembler('manual');
  asmSingle.pushMessage({
    tokens: [{ text: 'ใช่', is_final: false, language: 'th', confidence: 0.9 }],
  });
  asmSingle.markPendingFlush();
  const singleRes = asmSingle.pushMessage({
    tokens: [{ text: '<fin>', is_final: true }],
  });
  assert.equal(singleRes.completedTurn?.text, 'ใช่');
  assert.equal(singleRes.completedTurn?.unemittedInputDelta, 'ใช่');

  // Case 3: Normal Soniox <fin> frame with finalized replacement must NOT duplicate
  const asmNormal = new SonioxLiveTurnAssembler('manual');
  asmNormal.pushMessage({
    tokens: [{ text: 'ครับ', is_final: false, language: 'th', confidence: 0.8 }],
  });
  asmNormal.markPendingFlush();
  const normalRes = asmNormal.pushMessage({
    tokens: [
      { text: 'ครับ', is_final: true, language: 'th', confidence: 0.92 },
      { text: '<fin>', is_final: true },
    ],
  });
  assert.equal(normalRes.completedTurn?.text, 'ครับ');
  assert.equal(normalRes.completedTurn?.unemittedInputDelta, undefined);
});

test('SonioxAutoTurnCoalescer.abortOnClose settles an active unended currentAsrTurnId without double-settling pending holds', () => {
  const emptyCompleted: number[] = [];
  const coalescer = new SonioxAutoTurnCoalescer({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    callbacks: {
      onInputTranscript: () => {},
      onDispatchTurn: () => {},
      onEmptyTurnComplete: (turnId) => emptyCompleted.push(turnId),
      flushFinalizedContinuation: () => null,
    },
  });
  const asm = new SonioxLiveTurnAssembler('auto');
  const partial = asm.pushMessage({
    tokens: [{ text: 'Hello there', is_final: true, language: 'en' }],
  });
  coalescer.handleAssembleResult(partial);
  assert.equal(coalescer.hasPendingHold(), false);
  assert.equal(coalescer.hasActiveAsrTurn(), true);

  coalescer.abortOnClose();
  assert.deepEqual(emptyCompleted, [1]);
  assert.equal(coalescer.hasActiveAsrTurn(), false);
});

test('isInvalidLiveTranslationOutput catches leaked directives, third-language scripts, short-input bloat, pure 2-char Thai echoes, and 4-char verbatim echoes', () => {
  // Leaked directives rejected mid-stream & final
  assert.equal(
    isInvalidLiveTranslationOutput({
      outputText: '[Translate English -> Thai | tone: couple] สวัสดี',
      sourceText: 'Hello',
      targetLang: 'th',
      isFinal: false,
    }),
    true
  );
  assert.equal(
    isInvalidLiveTranslationOutput({
      outputText: '[INTERPRETER REGISTER UPDATE — DO NOT SPEAK THIS NOTE]',
      sourceText: 'Hello',
      targetLang: 'th',
      isFinal: false,
    }),
    true
  );

  // Third-language scripts rejected immediately mid-stream & final
  assert.equal(
    isInvalidLiveTranslationOutput({
      outputText: '你好世界',
      sourceText: 'Hello world',
      targetLang: 'th',
      isFinal: false,
    }),
    true
  );
  assert.equal(
    isInvalidLiveTranslationOutput({
      outputText: '안녕하세요',
      sourceText: 'สวัสดี',
      targetLang: 'en',
      isFinal: true,
    }),
    true
  );

  // Short-input hallucination bloat (> 95 chars for <= 8 compact chars)
  assert.equal(
    isInvalidLiveTranslationOutput({
      outputText:
        'This is a very long hallucinated paragraph that goes on and on explaining things the speaker never even said in the room.',
      sourceText: 'หนู',
      targetLang: 'en',
      isFinal: false,
    }),
    true
  );

  // Pure 2-3 char Thai echo when EN/ET target requested
  assert.equal(
    isInvalidLiveTranslationOutput({
      outputText: 'ไป',
      sourceText: 'ไป',
      targetLang: 'en',
      isFinal: true,
    }),
    true
  );
  assert.equal(
    isInvalidLiveTranslationOutput({
      outputText: 'ใช่',
      sourceText: 'ใช่',
      targetLang: 'et',
      isFinal: true,
    }),
    true
  );

  // 4-char verbatim echo rejected while standalone quick replies stay exempt
  assert.equal(
    isInvalidLiveTranslationOutput({
      outputText: 'Home',
      sourceText: 'Home',
      targetLang: 'en',
      isFinal: true,
    }),
    true
  );
  assert.equal(
    isInvalidLiveTranslationOutput({
      outputText: 'Vale!',
      sourceText: 'ผิดนะ',
      targetLang: 'et',
      partnerLang: 'et',
      isFinal: true,
    }),
    false
  );
});

test('isLowConfidenceAutoNoiseFragment splits hesitation fillers from confidence-gated backchannels and restores 9fde122 confidence thresholds', () => {
  // Unconditional non-lexical hesitation fillers
  assert.equal(isLowConfidenceAutoNoiseFragment({}, 'auto', 'hmm'), true);
  assert.equal(isLowConfidenceAutoNoiseFragment({}, 'auto', 'mm...'), true);
  assert.equal(isLowConfidenceAutoNoiseFragment({}, 'auto', 'ฮึ'), true);
  // Ambiguous acknowledgements survive without confidence metadata and drop only at low confidence.
  for (const acknowledgement of ['อ่า', 'ah', 'oh']) {
    assert.equal(
      isLowConfidenceAutoNoiseFragment({}, 'auto', acknowledgement),
      false
    );
    assert.equal(
      isLowConfidenceAutoNoiseFragment(
        { avgConfidence: 0.4 },
        'auto',
        acknowledgement
      ),
      true,
      `Expected low-confidence "${acknowledgement}" to drop`
    );
    assert.equal(
      isLowConfidenceAutoNoiseFragment(
        { avgConfidence: 0.75 },
        'auto',
        acknowledgement
      ),
      false,
      `Expected clear "${acknowledgement}" to survive`
    );
  }

  // Borderline conversational backchannels: dropped on low conf, preserved on clear speech.
  // Thai backchannels use a gentler 0.50 floor so clear spoken "เออ/อืม" (yeah/right) survive.
  assert.equal(
    isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.45 }, 'auto', 'เออ'),
    true
  );
  assert.equal(
    isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.52 }, 'auto', 'เออ'),
    false
  );
  assert.equal(
    isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.88 }, 'auto', 'เออ'),
    false
  );
  assert.equal(
    isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.45 }, 'auto', 'อืม'),
    true
  );
  assert.equal(
    isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.5 }, 'auto', 'อืม'),
    false
  );
  assert.equal(
    isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.85 }, 'auto', 'อืม'),
    false
  );
  assert.equal(
    isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.55 }, 'auto', 'uh-huh'),
    true
  );
  assert.equal(
    isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.86 }, 'auto', 'uh-huh'),
    false
  );

  // Restored 9fde122 thresholds with Thai-aware floors:
  // Thai quick replies 0.34, Thai ultra-short 0.38, <=10c 0.38, general 0.32
  assert.equal(
    isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.33 }, 'auto', 'ใช่'),
    true
  );
  assert.equal(
    isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.34 }, 'auto', 'ใช่'),
    false
  );
  assert.equal(
    isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.36 }, 'auto', 'ไปกินข้าว'),
    true
  );
  assert.equal(
    isLowConfidenceAutoNoiseFragment(
      { avgConfidence: 0.3 },
      'auto',
      'What are you talking about now'
    ),
    true
  );
  assert.equal(
    isLowConfidenceAutoNoiseFragment(
      { avgConfidence: 0.35 },
      'auto',
      'What are you talking about now'
    ),
    false
  );
});

test('isStandaloneHesitationFiller matches bare fillers only and never real short replies', () => {
  for (const filler of [
    'hmm',
    'uh',
    'เอ่อ',
    '  hmm  ',
    'mm...',
    'uh!',
    'ฮึ',
  ]) {
    assert.equal(isStandaloneHesitationFiller(filler), true, `filler: ${filler}`);
  }
  for (const reply of [
    'yes',
    'why',
    'ครับ',
    'no',
    'ok',
    'เออ',
    'อืม',
    'uh-huh',
    'อะ',
    'อ่ะ',
    'อ่า',
    'ah',
    'oh',
  ]) {
    assert.equal(isStandaloneHesitationFiller(reply), false, `reply: ${reply}`);
  }
});

test('Thai pickup: everyday short Thai replies/replies survive and Thai short floors are gentler', () => {
  // Everyday short spoken Thai replies survive moderate ASR confidence (quickReplyFloor 0.34)
  for (const phrase of [
    'หิว',
    'ร้อน',
    'เอา',
    'ครับ',
    'ค่ะ',
    'เปล่า',
    'ไม่รู้',
    'ดีมาก',
    'อะไร',
    'อะไรนะ',
    'ทำไม',
    'เมื่อไหร่',
    'เท่าไหร่',
    'กี่โมง',
    'ไม่เป็นไร',
    'เดี๋ยว',
    'ไปกัน',
    'มาแล้ว',
    'ไม่เอา',
    'อันนี้',
    'ตรงนี้',
    'ที่ไหน',
    'หิวแล้ว',
    'อิ่ม',
    'หนาว',
    'เหนื่อย',
    'ง่วง',
    'รักนะ',
    'คิดถึง',
    'รู้แล้ว',
    'เข้าใจ',
    'ดี',
    'สวย',
    'น่ารัก',
    'เก่ง',
    'เผ็ด',
    'หวาน',
    'เค็ม',
    'เปรี้ยว',
    'จริง',
    'จริงดิ',
    'จริงอ่ะ',
    'เหรอ',
    'ไปไหม',
    'ไปมั้ย',
    'เอาไหม',
    'เอามั้ย',
  ]) {
    assert.equal(
      isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.35 }, 'auto', phrase),
      false,
      `Expected Thai quick reply "${phrase}" to survive at 0.35`
    );
  }

  // Non-listed ultra-short Thai words use 0.38 floor instead of the Latin 0.45 cliff
  assert.equal(
    isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.39 }, 'auto', 'หนู'),
    false
  );
  assert.equal(
    isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.39 }, 'auto', 'ไป'),
    false
  );
  assert.equal(
    isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.37 }, 'auto', 'หนู'),
    true
  );

  // Thai borderline backchannels (อะ/อ่ะ/เออ/อืม) survive clear speech at >= 0.50
  for (const phrase of ['อะ', 'อ่ะ', 'เออ', 'อืม', 'อือ']) {
    assert.equal(
      isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.55 }, 'auto', phrase),
      false,
      `Expected Thai backchannel "${phrase}" to survive at 0.55`
    );
    assert.equal(
      isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.45 }, 'auto', phrase),
      true,
      `Expected low-confidence Thai backchannel "${phrase}" to drop at 0.45`
    );
  }
});

test('isStaleContextParrotOutput catches parroted prior translations while preserving genuine human repetitions and short common phrases', () => {
  const recent = [
    {
      speaker: 'en' as const,
      originalText: 'Where should we eat dinner tonight?',
      translatedText: 'คืนนี้เราไปกินข้าวเย็นที่ไหนดีนะ',
    },
  ];

  // Unrelated new input parroting prior Thai translation (even with minor particle shift) -> caught!
  assert.equal(
    isStaleContextParrotOutput({
      outputText: 'คืนนี้เราไปกินข้าวเย็นที่ไหนดีนะ!',
      sourceText: 'Let us head out soon',
      recentContext: recent,
    }),
    true
  );

  // Genuine human repetition of the same question -> preserved!
  assert.equal(
    isStaleContextParrotOutput({
      outputText: 'คืนนี้เราไปกินข้าวเย็นที่ไหนดีนะ',
      sourceText: 'Where should we eat dinner tonight',
      recentContext: recent,
    }),
    false
  );

  // Short common phrase (< 12 compact chars) -> never falsely dropped
  assert.equal(
    isStaleContextParrotOutput({
      outputText: 'ไปกันเลย',
      sourceText: 'Okay',
      recentContext: [
        {
          speaker: 'en',
          originalText: 'Let us go now',
          translatedText: 'ไปกันเลย',
        },
      ],
    }),
    false
  );
});

test('shouldReleaseLiveOpeningBuffer releases fast on verified target script while holding meta-risk prefixes, directives, and empty output', () => {
  // Never releases empty or bracket-directive opening
  assert.equal(
    shouldReleaseLiveOpeningBuffer({
      outputText: '',
      sourceText: 'Hello',
      targetLang: 'th',
    }),
    false
  );
  assert.equal(
    shouldReleaseLiveOpeningBuffer({
      outputText: '[Translate English',
      sourceText: 'Hello',
      targetLang: 'th',
    }),
    false
  );

  // Fast Thai release (>= 4 Thai chars)
  assert.equal(
    shouldReleaseLiveOpeningBuffer({
      outputText: 'หิวหรือ',
      sourceText: 'Are you hungry?',
      targetLang: 'th',
    }),
    true
  );
  // Leading Latin loanword on Thai target waits until >= 6 Thai chars appear
  assert.equal(
    shouldReleaseLiveOpeningBuffer({
      outputText: 'Starbucks ',
      sourceText: 'Go to Starbucks',
      targetLang: 'th',
    }),
    false
  );
  assert.equal(
    shouldReleaseLiveOpeningBuffer({
      outputText: 'Starbucks ใกล้ๆ นี้นะ',
      sourceText: 'Go to Starbucks nearby',
      targetLang: 'th',
    }),
    true
  );

  // Fast English & Estonian release (>= 6 Latin chars or >= 2 + terminal punctuation)
  assert.equal(
    shouldReleaseLiveOpeningBuffer({
      outputText: 'Yes!',
      sourceText: 'ใช่เลย',
      targetLang: 'en',
    }),
    true
  );
  assert.equal(
    shouldReleaseLiveOpeningBuffer({
      outputText: 'Jah!',
      sourceText: 'ใช่',
      targetLang: 'et',
      partnerLang: 'et',
    }),
    true
  );
  assert.equal(
    shouldReleaseLiveOpeningBuffer({
      outputText: 'Sounds great',
      sourceText: 'ฟังดูดีเลย',
      targetLang: 'en',
    }),
    true
  );

  // Quote / meta-risk prefixes hold until >= 14 compact chars
  assert.equal(
    shouldReleaseLiveOpeningBuffer({
      outputText: '"Nu" is a',
      sourceText: 'หนู',
      targetLang: 'en',
    }),
    false
  );
  assert.equal(
    shouldReleaseLiveOpeningBuffer({
      outputText: 'I cannot',
      sourceText: 'หิวแล้ว',
      targetLang: 'en',
    }),
    false
  );
  assert.equal(
    shouldReleaseLiveOpeningBuffer({
      outputText: 'คำว่า "หนู"',
      sourceText: 'Nu',
      targetLang: 'th',
    }),
    false
  );
});

test('Pro Live model identifiers start with soniox- and extractStreamingTtsChunk handles EN/ET breaks and unspaced Thai grapheme clusters safely', () => {
  assert.equal(
    SONIOX_PRO_LIVE_TEXT_MODEL,
    'soniox-stt-rt-v6+soniox_gemini_polish-text'
  );
  assert.equal(
    SONIOX_PRO_LIVE_VOICE_MODEL,
    'soniox-stt-rt-v6+soniox_gemini_polish+soniox-tts-rt-v2'
  );
  assert.ok(SONIOX_PRO_LIVE_TEXT_MODEL.startsWith('soniox-'));
  assert.ok(SONIOX_PRO_LIVE_VOICE_MODEL.startsWith('soniox-'));

  // Below 24 chars -> hold
  assert.deepEqual(extractStreamingTtsChunk('Hello there, ', 'en'), {
    emit: '',
    remainder: 'Hello there, ',
  });

  // >= 24 chars with trailing whitespace/punctuation -> flush full buffer
  assert.deepEqual(
    extractStreamingTtsChunk('That sounds really good, ', 'en'),
    {
      emit: 'That sounds really good, ',
      remainder: '',
    }
  );

  // >= 24 chars with internal break -> flush up to latest break, preserve partial tail word
  assert.deepEqual(
    extractStreamingTtsChunk('That sounds really good, let us go', 'en'),
    {
      emit: 'That sounds really good, let us ',
      remainder: 'go',
    }
  );

  // Unspaced English word >= 48 chars -> never splits mid-word
  const longWord = 'a'.repeat(55);
  assert.deepEqual(extractStreamingTtsChunk(longWord, 'en'), {
    emit: '',
    remainder: longWord,
  });

  // Unspaced Thai >= 48 chars where index 48..49 are Thai combining vowel + tone mark (\u0E34\u0E48):
  // MUST keep consonant + combining marks together and never start remainder with a combining mark!
  const thaiPrefix = 'ก'.repeat(47); // indices 0..46
  const thaiWithCombining = `${thaiPrefix}ข\u0E34\u0E48มากเลย`; // index 47='ข', 48='\u0E34', 49='\u0E48', 50='ม'
  const splitCombining = extractStreamingTtsChunk(thaiWithCombining, 'th');
  assert.equal(splitCombining.emit, `${thaiPrefix}ข\u0E34\u0E48`);
  assert.equal(splitCombining.remainder, 'มากเลย');
  assert.doesNotMatch(
    splitCombining.remainder,
    /^[\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]/
  );

  // Unspaced Thai ending right on a leading vowel (`เ`) at length 48 -> hold `เ` for next delta
  const thaiEndingLeadingVowel = `${'ก'.repeat(47)}เ`;
  const splitLeadingAtEnd = extractStreamingTtsChunk(
    thaiEndingLeadingVowel,
    'th'
  );
  assert.equal(splitLeadingAtEnd.emit, 'ก'.repeat(47));
  assert.equal(splitLeadingAtEnd.remainder, 'เ');

  // Unspaced Thai with leading vowel `เ` at index 47 followed by consonant + combining mark `กิ่` -> keeps full syllable together
  const thaiLeadingMid = `${'ก'.repeat(47)}เก\u0E34\u0E48นไป`;
  const splitLeadingMid = extractStreamingTtsChunk(thaiLeadingMid, 'th');
  assert.equal(splitLeadingMid.emit, `${'ก'.repeat(47)}เก\u0E34\u0E48`);
  assert.equal(splitLeadingMid.remainder, 'นไป');

  // Unspaced Thai with sara am (`ำ`, \u0E33) right at index 48 (`ทำ` / `น้ำ`) -> never split before `ำ`
  const thaiWithSaraAm = `${'ก'.repeat(47)}ท\u0E33อะไร`;
  const splitSaraAm = extractStreamingTtsChunk(thaiWithSaraAm, 'th');
  assert.equal(splitSaraAm.emit, `${'ก'.repeat(47)}ทำ`);
  assert.equal(splitSaraAm.remainder, 'อะไร');

  const thaiWithToneAndSaraAm = `${'ก'.repeat(47)}น\u0E49\u0E33เย็น`;
  const splitToneSaraAm = extractStreamingTtsChunk(thaiWithToneAndSaraAm, 'th');
  assert.equal(splitToneSaraAm.emit, `${'ก'.repeat(47)}น้ำ`);
  assert.equal(splitToneSaraAm.remainder, 'เย็น');
});

test('buildSonioxToGeminiLiveSystemInstruction includes quote-wrapping guard in text mode', () => {
  const textPrompt = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'en',
    tone: 'couple',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    outputMode: 'text',
    directionLock: 'to-th',
  });
  assert.match(
    textPrompt,
    /NEVER wrap the translation in surrounding quotation marks unless quoting speech inside the utterance/
  );

  const spokenPrompt = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'en',
    tone: 'couple',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    outputMode: 'spoken',
    directionLock: 'to-th',
  });
  assert.doesNotMatch(
    spokenPrompt,
    /NEVER wrap the translation in surrounding quotation marks/
  );
});

test('buildSonioxLiveStartConfig supports sampleRate 8000, scenePreset, sessionGlossary, relaxed pausePacing, and diarization', () => {
  const cfg = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'polite',
    sampleRate: 8000,
    scenePreset: 'dining',
    sessionGlossary: 'Som Tam, Thonglor; BTS Asok',
    pausePacing: 'relaxed',
    enableSpeakerDiarization: true,
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
  });
  assert.equal(cfg.sample_rate, 8000);
  assert.equal(cfg.max_endpoint_delay_ms, SONIOX_MAX_ENDPOINT_DELAY_RELAXED_MS);
  assert.equal(cfg.enable_speaker_diarization, true);
  assert.equal(cfg.language_hints_strict, undefined);
  assert.ok(cfg.context?.general?.some((g) => g.key === 'scene' && g.value === 'dining'));
  assert.ok(cfg.context?.general?.some((g) => g.key === 'domain' && /restaurant dining/i.test(g.value)));
  assert.ok(
    cfg.context?.general?.some(
      (g) =>
        g.key === 'languages' &&
        g.value === 'spoken Thai (colloquial and polite) and spoken English'
    )
  );
  assert.ok(cfg.context?.terms?.includes('Som Tam'));
  assert.ok(cfg.context?.terms?.includes('Thonglor'));
  assert.ok(cfg.context?.terms?.includes('BTS Asok'));
  assert.equal(cfg.context?.text, undefined);
  assert.ok(JSON.stringify(cfg.context).length < 8000);
});

test('SonioxLiveTurnAssembler retains per-token timestamps, uncertainSpans, speakingRateWpm, thirdLangRatio, and bounded provisionalText', () => {
  const asm = new SonioxLiveTurnAssembler('auto', 'en');

  // Provisional text bounded at 15 tokens / 120 chars and proc ms forwarded
  const manyProvTokens = Array.from({ length: 20 }, (_, i) => ({
    text: `word${i} `,
    is_final: false,
    language: 'en',
  }));
  const provRes = asm.pushMessage({
    tokens: manyProvTokens,
    final_audio_proc_ms: 1400,
    total_audio_proc_ms: 1800,
  });
  assert.equal(provRes.finalAudioProcMs, 1400);
  assert.equal(provRes.totalAudioProcMs, 1800);
  assert.ok(provRes.provisionalText);
  assert.ok(provRes.provisionalText.split(/\s+/).length <= 15);
  assert.ok(provRes.provisionalText.length <= 120);
  assert.doesNotMatch(provRes.provisionalText, /\bword0\b/);
  assert.match(provRes.provisionalText, /\bword19\b/);

  // Completed turn with timestamps, low-conf numeric entity, and speaker tag
  const doneRes = asm.pushMessage({
    tokens: [
      { text: 'It ', is_final: true, language: 'en', confidence: 0.96, start_ms: 0, end_ms: 300, speaker: '1' },
      { text: 'costs ', is_final: true, language: 'en', confidence: 0.95, start_ms: 300, end_ms: 700, speaker: '1' },
      { text: '500', is_final: true, language: 'en', confidence: 0.62, start_ms: 700, end_ms: 1100, speaker: '1' },
      { text: ' baht', is_final: true, language: 'en', confidence: 0.94, start_ms: 1100, end_ms: 1500, speaker: '1' },
      { text: '<end>', is_final: true },
    ],
  });
  const turn = doneRes.completedTurn;
  assert.ok(turn);
  assert.equal(turn.text, 'It costs 500 baht');
  assert.equal(turn.durationMs, 1500);
  assert.equal(turn.speaker, '1');
  assert.equal(turn.speakingRateWpm, 160);
  assert.ok(typeof turn.minConfidence === 'number' && turn.minConfidence < 0.68);
  assert.equal(turn.uncertainSpans?.length, 1);
  const firstSpan = turn.uncertainSpans?.[0];
  assert.ok(firstSpan);
  assert.equal(firstSpan.text, '500');
  assert.equal(firstSpan.isEntityOrNumber, true);
  assert.equal(turn.text.slice(firstSpan.start, firstSpan.end), '500');

  // Third-language ratio tracked for stray Spanish/Finnish tags
  const foreignRes = asm.pushMessage({
    tokens: [
      { text: 'kiitos ', is_final: true, language: 'fi', confidence: 0.5 },
      { text: 'paljon', is_final: true, language: 'fi', confidence: 0.5 },
      { text: '<end>', is_final: true },
    ],
  });
  const foreignTurn = foreignRes.completedTurn;
  assert.ok(foreignTurn);
  assert.equal(foreignTurn.thirdLangRatio, 1);
  assert.equal(
    isLowConfidenceAutoNoiseFragment(foreignTurn, 'auto', foreignTurn.text),
    true
  );
});

test('resolveAutoTurnCoalesceDelayMs holds trailing numbers/currencies/dates and bilingual mid-thought pauses', () => {
  // Trailing numbers/currencies/times/dates -> 750ms normal / 850ms relaxed
  for (const numPhrase of [
    'It costs 500',
    'ราคาห้าร้อย',
    'At 7',
    'On March',
    'Room 4',
    'See maksab 50',
  ]) {
    assert.equal(
      resolveAutoTurnCoalesceDelayMs({
        text: numPhrase,
        turnMode: 'auto',
        reason: 'endpoint',
      }),
      AUTO_TURN_COALESCE_NUMBER_MS,
      `Expected ${AUTO_TURN_COALESCE_NUMBER_MS}ms for "${numPhrase}"`
    );
    assert.equal(
      resolveAutoTurnCoalesceDelayMs({
        text: numPhrase,
        turnMode: 'auto',
        reason: 'endpoint',
        pausePacing: 'relaxed',
      }),
      AUTO_TURN_COALESCE_NUMBER_RELAXED_MS,
      `Expected ${AUTO_TURN_COALESCE_NUMBER_RELAXED_MS}ms relaxed for "${numPhrase}"`
    );
  }

  // Completed currency/clock sentence stays 0ms
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'It costs 500 baht.',
      turnMode: 'auto',
      reason: 'endpoint',
    }),
    0
  );
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'ราคาห้าร้อยบาท',
      turnMode: 'auto',
      reason: 'endpoint',
    }),
    0
  );

  // Bilingual mid-thought pauses -> 450ms normal / 650ms relaxed
  for (const fragment of ['Yesterday I went', 'We should go to', 'เมื่อวานเค้าไป', 'Ma pean']) {
    assert.equal(
      resolveAutoTurnCoalesceDelayMs({
        text: fragment,
        turnMode: 'auto',
        reason: 'endpoint',
      }),
      AUTO_TURN_COALESCE_BILINGUAL_GRACE_MS,
      `Expected ${AUTO_TURN_COALESCE_BILINGUAL_GRACE_MS}ms for "${fragment}"`
    );
    assert.equal(
      resolveAutoTurnCoalesceDelayMs({
        text: fragment,
        turnMode: 'auto',
        reason: 'endpoint',
        pausePacing: 'relaxed',
      }),
      AUTO_TURN_COALESCE_BILINGUAL_GRACE_RELAXED_MS,
      `Expected ${AUTO_TURN_COALESCE_BILINGUAL_GRACE_RELAXED_MS}ms relaxed for "${fragment}"`
    );
  }
  // Strong Estonian connector ("Ma tahan") retains full 800ms connector hold
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'Ma tahan',
      turnMode: 'auto',
      reason: 'endpoint',
    }),
    AUTO_TURN_COALESCE_CONNECTOR_MS
  );
});

test('restoreMissingQuestionMark restores "?" on Thai, Estonian, and English questions without mutating words or non-questions', () => {
  assert.equal(restoreMissingQuestionMark('กินข้าวหรือยัง', 'th'), 'กินข้าวหรือยัง?');
  assert.equal(restoreMissingQuestionMark('อันนี้เท่าไหร่คะ.', 'th'), 'อันนี้เท่าไหร่คะ?');
  assert.equal(restoreMissingQuestionMark('ไปไหมครับ', 'th'), 'ไปไหมครับ?');
  assert.equal(restoreMissingQuestionMark('จริงเหรอ', 'th'), 'จริงเหรอ?');
  assert.equal(restoreMissingQuestionMark('Kas sa tahad kohvi.', 'et'), 'Kas sa tahad kohvi?');
  assert.equal(restoreMissingQuestionMark('Kus see asub', 'et'), 'Kus see asub?');
  assert.equal(restoreMissingQuestionMark('Are you ready.', 'en'), 'Are you ready?');
  assert.equal(restoreMissingQuestionMark('What time is the flight', 'en'), 'What time is the flight?');
  assert.equal(restoreMissingQuestionMark('Sounds good, right', 'en'), 'Sounds good, right?');

  // Non-questions and already-punctuated questions stay untouched
  assert.equal(restoreMissingQuestionMark('ไม่เป็นไร', 'th'), 'ไม่เป็นไร');
  assert.equal(restoreMissingQuestionMark('ยังไงก็ได้', 'th'), 'ยังไงก็ได้');
  assert.equal(restoreMissingQuestionMark('ไม่รู้ว่าอะไร', 'th'), 'ไม่รู้ว่าอะไร');
  assert.equal(restoreMissingQuestionMark('I like that.', 'en'), 'I like that.');
  assert.equal(restoreMissingQuestionMark('Already a question?', 'en'), 'Already a question?');
});

test('isInvalidLiveTranslationOutput allows proper-noun/brand/numeric copy-through while rejecting leaked XML/partial directives', () => {
  for (const copyThrough of ['Starbucks', 'Central World', '500', '฿500']) {
    assert.equal(
      isInvalidLiveTranslationOutput({
        outputText: copyThrough,
        sourceText: copyThrough,
        targetLang: 'th',
        isFinal: true,
      }),
      false,
      `Expected valid copy-through to th for "${copyThrough}"`
    );
    assert.equal(
      isInvalidLiveTranslationOutput({
        outputText: copyThrough,
        sourceText: copyThrough,
        targetLang: 'en',
        isFinal: true,
      }),
      false,
      `Expected valid copy-through to en for "${copyThrough}"`
    );
  }

  // Known glossary term ("Sten") allowed via knownTerms
  assert.equal(
    isInvalidLiveTranslationOutput({
      outputText: 'Sten',
      sourceText: 'Sten',
      targetLang: 'th',
      isFinal: true,
      knownTerms: ['Sten', 'Ploy'],
    }),
    false
  );

  // Leaked XML delimiters & partial tag leaks rejected immediately
  assert.equal(
    isInvalidLiveTranslationOutput({
      outputText: '<utterance>สวัสดี</utterance>',
      sourceText: 'Hello',
      targetLang: 'th',
      isFinal: false,
    }),
    true
  );
  assert.equal(
    isInvalidLiveTranslationOutput({
      outputText: 'tone: couple | speaker: male สวัสดี',
      sourceText: 'Hello',
      targetLang: 'th',
      isFinal: false,
    }),
    true
  );
});

test('checkEntitySurvival verifies digits, Thai numerals, times, decimals, and speaker names survive MT', () => {
  assert.deepEqual(
    checkEntitySurvival('ราคา ฿1,500 เจอกัน 07:30 กับ Sten', 'Price 1500 baht, meet at 7:30 with Sten', ['Sten', 'Ploy']),
    { ok: true, missingDigits: [], missingNames: [] }
  );
  assert.deepEqual(
    checkEntitySurvival('ราคา ๕๐๐ บาท', 'It costs 500 baht', ['Sten']),
    { ok: true, missingDigits: [], missingNames: [] }
  );
  assert.deepEqual(
    checkEntitySurvival('See maksab 12,50 eurot', 'ราคา 12.50 ยูโร'),
    { ok: true, missingDigits: [], missingNames: [] }
  );

  // Dropped digit and dropped speaker name flagged deterministically
  assert.deepEqual(
    checkEntitySurvival('Pay Sten 2500 baht at 7:30', 'จ่ายเขาตอน 7:30 นะ', ['Sten', 'Ploy']),
    { ok: false, missingDigits: ['2500'], missingNames: ['Sten'] }
  );
});

test('SonioxLiveTurnAssembler and SonioxAutoTurnCoalescer emit empty provisional clear on retraction without finalizing', () => {
  // 1. Assembler: non-final -> empty tokens[] retracts once, subsequent empty frames do not spam
  const asm = new SonioxLiveTurnAssembler('auto', 'en');
  const first = asm.pushMessage({
    tokens: [{ text: 'hel', is_final: false, language: 'en' }],
  });
  assert.equal(first.provisionalText, 'hel');

  // Metadata-only frame without tokens array must NOT retract active provisional text
  const metaOnly = asm.pushMessage({ total_audio_proc_ms: 900 });
  assert.equal(metaOnly.provisionalText, undefined);
  assert.equal(asm.hasProvisionalText(), true);

  // Empty tokens[] retracts non-final hypothesis to empty string ''
  const retracted = asm.pushMessage({ tokens: [], total_audio_proc_ms: 1200 });
  assert.equal(retracted.provisionalText, '');
  assert.equal(asm.hasProvisionalText(), false);

  // Second empty tokens[] does NOT emit another clear
  const secondEmpty = asm.pushMessage({ tokens: [], total_audio_proc_ms: 1500 });
  assert.equal(secondEmpty.provisionalText, undefined);

  // 2. Assembler: non-final followed by <end> with no finalized tokens also retracts to ''
  const secondProv = asm.pushMessage({
    tokens: [{ text: 'uh', is_final: false, language: 'en' }],
  });
  assert.equal(secondProv.provisionalText, 'uh');
  const endRetract = asm.pushMessage({
    tokens: [{ text: '<end>', is_final: true }],
  });
  assert.equal(endRetract.completedTurn, null);
  assert.equal(endRetract.provisionalText, '');

  // 3. Assembler: manual pendingFlush preserves provisional across empty frame & bare <fin>
  const manualAsm = new SonioxLiveTurnAssembler('manual', 'en');
  assert.equal(
    manualAsm.pushMessage({
      tokens: [{ text: 'hello', is_final: false, language: 'en' }],
    }).provisionalText,
    'hello'
  );
  manualAsm.markPendingFlush();
  const pendingEmpty = manualAsm.pushMessage({ tokens: [] });
  assert.equal(pendingEmpty.provisionalText, undefined);
  assert.equal(manualAsm.hasProvisionalText(), true);

  // 4. Coalescer: forwards non-empty provisional, emits '' once on retraction, and skips '' on normal finalization
  const provisionalEvents: Array<{ text: string; turnId: number }> = [];
  const h = createCoalescerHarness({
    direction: 'en-to-th',
    onProvisionalTranscript: (text, turnId) =>
      provisionalEvents.push({ text, turnId }),
  });

  h.push({
    tokens: [{ text: 'cough', is_final: false, language: 'en' }],
  });
  h.push({ tokens: [] });
  h.push({ tokens: [] });

  assert.deepEqual(provisionalEvents, [
    { text: 'cough', turnId: 1 },
    { text: '', turnId: 1 },
  ]);

  // Normal finalization must NOT emit a redundant empty provisional clear
  provisionalEvents.length = 0;
  h.push({
    tokens: [{ text: 'hel', is_final: false, language: 'en' }],
  });
  h.push({
    tokens: [{ text: 'hello', is_final: true, language: 'en' }],
  });
  assert.deepEqual(provisionalEvents, [{ text: 'hel', turnId: 1 }]);
  assert.deepEqual(h.transcripts, [{ text: 'hello', turnId: 1 }]);
  h.coalescer.dispose();
});

test('SonioxLiveTurnAssembler preserves turnStartMs/turnEndMs, merges bounds, and splits turns on speaker_change when splitOnSpeakerChange is enabled', () => {
  const asm = new SonioxLiveTurnAssembler('auto', 'et', {
    splitOnSpeakerChange: true,
  });

  // Two speakers in one frame without <end> between them -> Speaker 1 flushes with reason 'speaker_change'
  const res = asm.pushMessage({
    tokens: [
      { text: 'Tere ', is_final: true, language: 'et', speaker: '1', start_ms: 100, end_ms: 400 },
      { text: 'kõigile', is_final: true, language: 'et', speaker: '1', start_ms: 400, end_ms: 900 },
      { text: 'Tsau ', is_final: true, language: 'et', speaker: '2', start_ms: 950, end_ms: 1200 },
      { text: 'ka!', is_final: true, language: 'et', speaker: '2', start_ms: 1200, end_ms: 1500 },
      { text: '<end>', is_final: true },
    ],
  });

  assert.equal(res.inputDelta, 'Tere kõigile');
  assert.ok(res.completedTurn);
  assert.equal(res.completedTurn.text, 'Tere kõigile');
  assert.equal(res.completedTurn.speaker, '1');
  assert.equal(res.completedTurn.reason, 'speaker_change');
  assert.equal(res.completedTurn.turnStartMs, 100);
  assert.equal(res.completedTurn.turnEndMs, 900);

  assert.equal(res.additionalCompletedTurns?.length, 1);
  const second = res.additionalCompletedTurns?.[0];
  assert.equal(second?.inputDelta, 'Tsau ka!');
  assert.equal(second?.completedTurn.text, 'Tsau ka!');
  assert.equal(second?.completedTurn.speaker, '2');
  assert.equal(second?.completedTurn.reason, 'endpoint');
  assert.equal(second?.completedTurn.turnStartMs, 950);
  assert.equal(second?.completedTurn.turnEndMs, 1500);

  // Across frames: Speaker 1 finalized in Frame 1, Speaker 2 starts in Frame 2 (no <end> yet)
  const f1 = asm.pushMessage({
    tokens: [
      { text: 'Mis kell on', is_final: true, language: 'et', speaker: '1', start_ms: 2000, end_ms: 2700 },
    ],
  });
  assert.equal(f1.completedTurn, null);
  const f2 = asm.pushMessage({
    tokens: [
      { text: 'Kell on ', is_final: true, language: 'et', speaker: '2', start_ms: 2800, end_ms: 3200 },
      { text: 'viis', is_final: false, language: 'et', speaker: '2', start_ms: 3200, end_ms: 3500 },
    ],
  });
  assert.equal(f2.completedTurn?.text, 'Mis kell on');
  assert.equal(f2.completedTurn?.speaker, '1');
  assert.equal(f2.completedTurn?.reason, 'speaker_change');
  assert.equal(f2.postCompleteInputDelta, 'Kell on ');
  assert.equal(f2.provisionalText, 'viis');

  // mergeCompletedSonioxTurns preserves outer turnStartMs and turnEndMs bounds
  const merged = mergeCompletedSonioxTurns(
    { text: 'It costs 500', speaker: '1', turnStartMs: 100, turnEndMs: 800, reason: 'endpoint' },
    { text: 'baht', speaker: '1', turnStartMs: 900, turnEndMs: 1300, reason: 'endpoint' }
  );
  assert.equal(merged.turnStartMs, 100);
  assert.equal(merged.turnEndMs, 1300);
});

test('SonioxAutoTurnCoalescer never merges held turn with a different speaker ID and dispatches both cleanly', () => {
  const h = createCoalescerHarness({
    direction: 'en-to-th',
    splitOnSpeakerChange: true,
    initialNowMs: 1000,
  });

  // Speaker 1 ends on dangling connector ("because.") -> held
  h.coalescer.handleAssembleResult({
    inputDelta: 'I want to go because.',
    completedTurn: {
      text: 'I want to go because.',
      speaker: '1',
      reason: 'endpoint',
    },
    receivedFinalizeAck: false,
    hasActiveSpeechTokens: true,
    activeSpeechText: 'I want to go because.',
    activeSpeechLangHint: 'en',
    activeSpeechSpeaker: '1',
  });
  assert.equal(h.coalescer.hasPendingHold(), true);
  assert.equal(h.dispatched.length, 0);

  // Speaker 2 jumps in before timer fires -> Speaker 1 dispatches immediately, Speaker 2 gets fresh turnId!
  h.advance(200);
  h.coalescer.handleCompletedTurn(
    {
      text: 'Let us eat first!',
      speaker: '2',
      reason: 'endpoint',
    },
    false
  );
  assert.equal(h.activeTimerCount(), 0);
  assert.equal(h.dispatched.length, 2);
  assert.equal(h.dispatched[0]?.turn.text, 'I want to go because.');
  assert.equal(h.dispatched[0]?.turn.speaker, '1');
  assert.equal(h.dispatched[1]?.turn.text, 'Let us eat first!');
  assert.equal(h.dispatched[1]?.turn.speaker, '2');
  assert.notEqual(h.dispatched[0]?.turnId, h.dispatched[1]?.turnId);
  assert.ok(h.transcripts.some((i) => i.turnId === h.dispatched[1]?.turnId && i.text === 'Let us eat first!'));
  h.coalescer.dispose();
});

test('Gathering Mode system instruction, SonioxSessionContextTracker speakerLabel, and turn prompt gender override render multi-speaker context cleanly', () => {
  const sysPrompt = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'et',
    tone: 'couple',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    gatheringMode: true,
  });
  assert.match(sysPrompt, /multi-speaker gathering interpreter/i);
  assert.match(sysPrompt, /Estonian/);
  assert.match(sysPrompt, /ครับ/);
  assert.match(sysPrompt, /ค่ะ/);
  assert.match(sysPrompt, /address the group naturally/i);
  assert.doesNotMatch(sysPrompt, /couple/i);
  assert.doesNotMatch(sysPrompt, /เค้า\/เธอ/);

  const tracker = new SonioxSessionContextTracker(undefined, 4);
  tracker.push(
    { speaker: 'et', originalText: 'Tere kõigile!', translatedText: 'สวัสดีทุกคนครับ' },
    'Speaker 1'
  );
  tracker.push({
    speaker: 'et',
    originalText: 'Kas kohvi tahad?',
    translatedText: 'เอากาแฟไหมครับ',
    speakerLabel: 'Marko',
  });
  tracker.push({
    speaker: 'th',
    originalText: 'เอาค่ะ ขอบคุณมาก',
    translatedText: 'Jah, suur aitäh!',
  });

  const turnPrompt = buildSonioxToGeminiLiveTurnPrompt({
    text: 'Kohe toon sulle',
    sourceLang: 'et',
    targetLang: 'th',
    tone: 'polite',
    speakerGender: 'neutral',
    speakerGenderOverride: 'female',
    speakerLabel: 'Liis',
    gatheringMode: true,
    partnerLang: 'et',
    recentContext: tracker.getRecent(3),
  });

  assert.match(turnPrompt, /Liis/);
  assert.match(turnPrompt, /female \(ค่ะ\/คะ\/นะคะ\)/);
  assert.match(turnPrompt, /- \[Speaker 1\]: "Tere kõigile!" -> Thai: "สวัสดีทุกคนครับ"/);
  assert.match(turnPrompt, /- \[Marko\]: "Kas kohvi tahad\?" -> Thai: "เอากาแฟไหมครับ"/);
  assert.match(turnPrompt, /- \[Thai speaker\]: "เอาค่ะ ขอบคุณมาก" -> Estonian: "Jah, suur aitäh!"/);
});

test('SonioxLiveTurnAssembler never splits on speaker_change in manual tap-to-speak mode even if splitOnSpeakerChange is passed', () => {
  const manualAsm = new SonioxLiveTurnAssembler('manual', 'et', {
    splitOnSpeakerChange: true,
  });

  const mid = manualAsm.pushMessage({
    tokens: [
      { text: 'Tere ', is_final: true, language: 'et', speaker: '1', start_ms: 0, end_ms: 500 },
      { text: 'kõigile, ', is_final: true, language: 'et', speaker: '2', start_ms: 500, end_ms: 1100 },
      { text: 'kuidas läheb?', is_final: true, language: 'et', speaker: '2', start_ms: 1100, end_ms: 1800 },
    ],
  });
  assert.equal(mid.completedTurn, null, 'Manual mode must never split mid-recording on speaker flicker');
  assert.equal(mid.additionalCompletedTurns, undefined);
  assert.equal(mid.inputDelta, 'Tere kõigile, kuidas läheb?');

  manualAsm.markPendingFlush();
  const fin = manualAsm.pushMessage({
    tokens: [{ text: '<fin>', is_final: true }],
  });
  assert.ok(fin.completedTurn);
  assert.equal(fin.completedTurn.reason, 'finalize');
  assert.equal(fin.completedTurn.text, 'Tere kõigile, kuidas läheb?');
});

test('canMergeAutoLiveTurns and SonioxAutoTurnCoalescer ignore diarization flicker on non-splitting th lane while still splitting partner lane', () => {
  // 1. canMergeAutoLiveTurns defaults splitOnSpeakerChange to false (merges despite speaker flicker)
  const thFrag1: CompletedSonioxTurn = {
    text: 'เมื่อวานเค้าไป',
    detectedLangHint: 'th',
    speaker: '1',
    reason: 'endpoint',
  };
  const thFrag2: CompletedSonioxTurn = {
    text: 'ตลาดกับเพื่อนนะ',
    detectedLangHint: 'th',
    speaker: '2',
    reason: 'endpoint',
  };
  assert.equal(
    canMergeAutoLiveTurns({
      first: thFrag1,
      second: thFrag2,
      direction: 'th-to-et',
      partnerLang: 'et',
    }),
    true
  );
  assert.equal(
    canMergeAutoLiveTurns({
      first: thFrag1,
      second: thFrag2,
      direction: 'th-to-et',
      partnerLang: 'et',
      splitOnSpeakerChange: false,
    }),
    true
  );
  assert.equal(
    canMergeAutoLiveTurns({
      first: thFrag1,
      second: thFrag2,
      direction: 'th-to-et',
      partnerLang: 'et',
      splitOnSpeakerChange: true,
    }),
    false
  );

  // 2. Hands-free Thai lane (splitOnSpeakerChange: false) merges continuation cleanly despite speaker flicker
  //    both when continuation deltas stream before <end> AND when continuation completes in one frame.
  const th = createCoalescerHarness({
    direction: 'th-to-et',
    partnerLang: 'et',
    splitOnSpeakerChange: false,
    initialNowMs: 1000,
  });

  // Case 2a: Held Thai fragment (speaker '1') -> streamed continuation delta (speaker '2') -> <end> (speaker '2')
  th.coalescer.handleAssembleResult({
    inputDelta: 'เมื่อวานเค้าไป',
    completedTurn: thFrag1,
    receivedFinalizeAck: false,
    hasActiveSpeechTokens: true,
    activeSpeechText: 'เมื่อวานเค้าไป',
    activeSpeechLangHint: 'th',
    activeSpeechSpeaker: '1',
  });
  assert.equal(th.coalescer.hasPendingHold(), true);
  assert.equal(th.dispatched.length, 0);

  th.advance(150);
  th.coalescer.handleAssembleResult({
    inputDelta: 'ตลาดกับเพื่อนนะ',
    completedTurn: null,
    receivedFinalizeAck: false,
    hasActiveSpeechTokens: true,
    activeSpeechText: 'ตลาดกับเพื่อนนะ',
    activeSpeechLangHint: 'th',
    activeSpeechSpeaker: '2',
  });
  th.advance(100);
  th.coalescer.handleAssembleResult({
    inputDelta: '',
    completedTurn: thFrag2,
    receivedFinalizeAck: false,
    hasActiveSpeechTokens: false,
  });

  assert.equal(th.dispatched.length, 1, 'Thai lane must merge despite diarization flicker');
  assert.equal(th.dispatched[0]?.turnId, 1);
  assert.equal(th.dispatched[0]?.turn.text, 'เมื่อวานเค้าไปตลาดกับเพื่อนนะ');
  assert.deepEqual(th.transcripts, [
    { turnId: 1, text: 'เมื่อวานเค้าไป' },
    { turnId: 1, text: 'ตลาดกับเพื่อนนะ' },
  ]);

  // Case 2b: Held Thai fragment (speaker '1') -> single-frame continuation (emittedContinuationText=false) with speaker '2'
  th.advance(500);
  th.coalescer.handleAssembleResult({
    inputDelta: 'พรุ่งนี้จะไป',
    completedTurn: {
      text: 'พรุ่งนี้จะไป',
      detectedLangHint: 'th',
      speaker: '1',
      reason: 'endpoint',
    },
    receivedFinalizeAck: false,
    hasActiveSpeechTokens: true,
    activeSpeechText: 'พรุ่งนี้จะไป',
    activeSpeechLangHint: 'th',
    activeSpeechSpeaker: '1',
  });
  assert.equal(th.coalescer.hasPendingHold(), true);

  th.advance(200);
  th.coalescer.handleCompletedTurn(
    {
      text: 'ทะเลกันไหมคะ',
      detectedLangHint: 'th',
      speaker: '2',
      reason: 'endpoint',
    },
    false
  );
  assert.equal(th.dispatched.length, 2);
  assert.equal(th.dispatched[1]?.turn.text, 'พรุ่งนี้จะไปทะเลกันไหมคะ');
  th.coalescer.dispose();

  // 3. Partner lane (splitOnSpeakerChange: true) STILL splits Speaker 1 vs Speaker 2 cleanly,
  //    while staying merged if untagged continuation text was already emitted onto held.turnId.
  const partner = createCoalescerHarness({
    direction: 'et-to-th',
    partnerLang: 'et',
    splitOnSpeakerChange: true,
    initialNowMs: 2000,
  });

  // Case 3a: Speaker 1 held ("Ma tahan") -> Speaker 2 jumps in -> splits into 2 turns
  partner.coalescer.handleAssembleResult({
    inputDelta: 'Ma tahan',
    completedTurn: {
      text: 'Ma tahan',
      detectedLangHint: 'et',
      speaker: '1',
      reason: 'endpoint',
    },
    receivedFinalizeAck: false,
    hasActiveSpeechTokens: true,
    activeSpeechText: 'Ma tahan',
    activeSpeechLangHint: 'et',
    activeSpeechSpeaker: '1',
  });
  assert.equal(partner.coalescer.hasPendingHold(), true);

  partner.advance(150);
  partner.coalescer.handleAssembleResult({
    inputDelta: 'Lähme sööma!',
    completedTurn: {
      text: 'Lähme sööma!',
      detectedLangHint: 'et',
      speaker: '2',
      reason: 'endpoint',
    },
    receivedFinalizeAck: false,
    hasActiveSpeechTokens: true,
    activeSpeechText: 'Lähme sööma!',
    activeSpeechLangHint: 'et',
    activeSpeechSpeaker: '2',
  });

  assert.equal(partner.dispatched.length, 2, 'Partner lane with splitOnSpeakerChange: true must split Speaker 1 vs Speaker 2');
  assert.equal(partner.dispatched[0]?.turn.text, 'Ma tahan');
  assert.equal(partner.dispatched[0]?.turn.speaker, '1');
  assert.equal(partner.dispatched[1]?.turn.text, 'Lähme sööma!');
  assert.equal(partner.dispatched[1]?.turn.speaker, '2');
  assert.notEqual(partner.dispatched[0]?.turnId, partner.dispatched[1]?.turnId);

  // Case 3b: Partner lane where untagged continuation delta was buffered until <end> with
  // speaker '2' -> splits Speaker 1 ("Ma tahan") and Speaker 2 ("kohvi palun.") cleanly with
  // zero duplicate text (untagged continuation is NOT streamed onto held.turnId).
  partner.advance(500);
  partner.coalescer.handleAssembleResult({
    inputDelta: 'Ma tahan',
    completedTurn: {
      text: 'Ma tahan',
      detectedLangHint: 'et',
      speaker: '1',
      reason: 'endpoint',
    },
    receivedFinalizeAck: false,
    hasActiveSpeechTokens: true,
    activeSpeechText: 'Ma tahan',
    activeSpeechLangHint: 'et',
    activeSpeechSpeaker: '1',
  });
  const heldTurnId = partner.transcripts[partner.transcripts.length - 1]?.turnId;
  partner.advance(100);
  partner.coalescer.handleAssembleResult({
    inputDelta: 'kohvi palun.',
    completedTurn: null,
    receivedFinalizeAck: false,
    hasActiveSpeechTokens: true,
    activeSpeechText: 'kohvi palun.',
    activeSpeechLangHint: 'et',
    // No speaker tag yet during streaming
  });
  partner.advance(100);
  partner.coalescer.handleAssembleResult({
    inputDelta: '',
    completedTurn: {
      text: 'kohvi palun.',
      detectedLangHint: 'et',
      speaker: '2',
      reason: 'endpoint',
    },
    receivedFinalizeAck: false,
    hasActiveSpeechTokens: false,
  });

  assert.equal(partner.dispatched.length, 4);
  assert.equal(partner.dispatched[2]?.turnId, heldTurnId);
  assert.equal(partner.dispatched[2]?.turn.text, 'Ma tahan');
  assert.equal(partner.dispatched[2]?.turn.speaker, '1');
  assert.equal(partner.dispatched[3]?.turn.text, 'kohvi palun.');
  assert.equal(partner.dispatched[3]?.turn.speaker, '2');
  assert.notEqual(partner.dispatched[2]?.turnId, partner.dispatched[3]?.turnId);
  assert.deepEqual(
    partner.transcripts.filter((t) => t.turnId === heldTurnId).map((t) => t.text),
    ['Ma tahan']
  );
  assert.deepEqual(
    partner.transcripts
      .filter((t) => t.turnId === partner.dispatched[3]?.turnId)
      .map((t) => t.text),
    ['kohvi palun.']
  );
  partner.coalescer.dispose();
});

test('SonioxAutoTurnCoalescer merges buffered untagged continuation when speaker tag resolves to held speaker and on untagged end', () => {
  const h = createCoalescerHarness({
    direction: 'et-to-th',
    partnerLang: 'et',
    splitOnSpeakerChange: true,
    initialNowMs: 5000,
  });

  // Held Speaker 1 turn ("Ma tahan")
  h.coalescer.handleAssembleResult({
    inputDelta: 'Ma tahan',
    completedTurn: {
      text: 'Ma tahan',
      detectedLangHint: 'et',
      speaker: '1',
      reason: 'endpoint',
    },
    receivedFinalizeAck: false,
    hasActiveSpeechTokens: true,
    activeSpeechText: 'Ma tahan',
    activeSpeechLangHint: 'et',
    activeSpeechSpeaker: '1',
  });
  const heldTurnId = h.transcripts[h.transcripts.length - 1]?.turnId;
  assert.equal(h.coalescer.hasPendingHold(), true);
  assert.equal(h.transcripts.length, 1);

  // Untagged continuation delta must be buffered instead of streamed onto held.turnId.
  h.advance(100);
  h.coalescer.handleAssembleResult({
    inputDelta: 'kohvi palun.',
    completedTurn: null,
    receivedFinalizeAck: false,
    hasActiveSpeechTokens: true,
    activeSpeechText: 'kohvi palun.',
    activeSpeechLangHint: 'et',
  });
  assert.equal(h.transcripts.length, 1, 'Untagged continuation must stay buffered');

  // Same speaker resolves on <end>: buffered delta flushes onto heldTurnId and merges.
  h.advance(100);
  h.coalescer.handleAssembleResult({
    inputDelta: '',
    completedTurn: {
      text: 'kohvi palun.',
      detectedLangHint: 'et',
      speaker: '1',
      reason: 'endpoint',
    },
    receivedFinalizeAck: false,
    hasActiveSpeechTokens: false,
  });
  assert.equal(h.dispatched.length, 1);
  assert.equal(h.dispatched[0]?.turnId, heldTurnId);
  assert.equal(h.dispatched[0]?.turn.text, 'Ma tahan kohvi palun.');
  assert.equal(h.dispatched[0]?.turn.speaker, '1');
  assert.deepEqual(
    h.transcripts.filter((t) => t.turnId === heldTurnId).map((t) => t.text).join(''),
    'Ma tahan kohvi palun.'
  );

  // Untagged <end> continuation also merges and flushes buffered deltas onto held.turnId.
  h.advance(500);
  h.coalescer.handleAssembleResult({
    inputDelta: 'Ma tahan',
    completedTurn: {
      text: 'Ma tahan',
      detectedLangHint: 'et',
      speaker: '1',
      reason: 'endpoint',
    },
    receivedFinalizeAck: false,
    hasActiveSpeechTokens: true,
    activeSpeechText: 'Ma tahan',
    activeSpeechLangHint: 'et',
    activeSpeechSpeaker: '1',
  });
  assert.equal(h.coalescer.hasPendingHold(), true);
  const heldTurnId2 = h.transcripts[h.transcripts.length - 1]?.turnId;
  h.advance(100);
  h.coalescer.handleAssembleResult({
    inputDelta: 'kohvi',
    completedTurn: null,
    receivedFinalizeAck: false,
    hasActiveSpeechTokens: true,
    activeSpeechText: 'kohvi',
    activeSpeechLangHint: 'et',
  });
  const transcriptCountBeforeEnd = h.transcripts.length;
  h.advance(100);
  h.coalescer.handleAssembleResult({
    inputDelta: '',
    completedTurn: {
      text: 'kohvi',
      detectedLangHint: 'et',
      reason: 'endpoint',
    },
    receivedFinalizeAck: false,
    hasActiveSpeechTokens: false,
  });
  h.advance(3000);
  assert.equal(h.dispatched.length, 2);
  assert.equal(h.dispatched[1]?.turnId, heldTurnId2);
  assert.equal(h.dispatched[1]?.turn.text, 'Ma tahan kohvi');
  assert.equal(h.dispatched[1]?.turn.speaker, '1');
  assert.ok(h.transcripts.length > transcriptCountBeforeEnd);
  assert.deepEqual(
    h.transcripts.filter((t) => t.turnId === heldTurnId2).map((t) => t.text).join(''),
    'Ma tahan kohvi'
  );
  h.coalescer.dispose();
});

test('buildSonioxToGeminiLiveSystemInstruction appends relationship preset policy only when present', () => {
  const legacy = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'et',
    tone: 'polite',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
  });
  assert.doesNotMatch(legacy, /Relationship preset/);
  assert.doesNotMatch(legacy, /Estonian address form/);

  const withUndefined = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'et',
    tone: 'polite',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    relationshipPreset: undefined,
  });
  assert.equal(withUndefined, legacy);

  const elder = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'et',
    tone: 'polite',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    relationshipPreset: 'elder',
  });
  assert.match(elder, /Relationship preset \(elder, male speaker\)/);
  assert.match(elder, /Estonian address form: use teie\/teid\/teile/);

  const toPartner = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'et',
    tone: 'polite',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    directionLock: 'to-partner',
    relationshipPreset: 'elder',
  });
  assert.doesNotMatch(toPartner, /Relationship preset \(elder, male speaker\)/);
  assert.match(toPartner, /Estonian address form: use teie\/teid\/teile/);

  const toTh = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'et',
    tone: 'polite',
    enSpeakerGender: 'female',
    thSpeakerGender: 'male',
    directionLock: 'to-th',
    relationshipPreset: 'partner',
  });
  assert.match(toTh, /Relationship preset \(partner, female speaker\)/);
  assert.doesNotMatch(toTh, /Estonian address form/);
});

test('buildSonioxToGeminiLiveSystemInstruction stays compact while strengthening Thai prices/times, code-switching, short replies, and spoken Estonian guidance', () => {
  const enToTh = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'en',
    tone: 'couple',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    directionLock: 'to-th',
  });
  const etToTh = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'et',
    tone: 'polite',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    directionLock: 'to-th',
  });
  const thToEn = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'en',
    tone: 'couple',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    directionLock: 'to-partner',
  });
  const thToEt = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'et',
    tone: 'couple',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    directionLock: 'to-partner',
  });
  const gatheringEt = buildSonioxToGeminiLiveSystemInstruction({
    partnerLang: 'et',
    tone: 'couple',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    gatheringMode: true,
  });

  // Prompt-tightening regression budgets (including the unconditional
  // only-two-languages SEA/Finnish guard added in Sprint 25).
  assert.ok(enToTh.length < 2900, `enToTh bloated to ${enToTh.length} chars`);
  assert.ok(etToTh.length < 3350, `etToTh bloated to ${etToTh.length} chars`);
  assert.ok(thToEn.length < 2550, `thToEn bloated to ${thToEn.length} chars`);
  assert.ok(thToEt.length < 2760, `thToEt bloated to ${thToEt.length} chars`);
  assert.ok(gatheringEt.length < 3700, `gatheringEt bloated to ${gatheringEt.length} chars`);

  for (const [sys, partnerName] of [
    [enToTh, 'English'],
    [thToEn, 'English'],
    [etToTh, 'Estonian'],
    [thToEt, 'Estonian'],
  ] as const) {
    assert.match(
      sys,
      new RegExp(
        `ONLY TWO LANGUAGES EXIST IN THIS CONVERSATION: Thai and ${partnerName}\\.`
      )
    );
    assert.match(sys, /Lao, Vietnamese, Indonesian, Malay, Burmese, Khmer, Filipino, Finnish/);
  }

  for (const sys of [enToTh, etToTh, thToEn, thToEt]) {
    assert.match(sys, /250 baht ↔ สองร้อยห้าสิบบาท/);
    assert.match(sys, /สามทุ่ม ↔ 9 PM \/ kell üheksa õhtul/);
    assert.match(sys, /บ่ายสอง ↔ 2 PM/);
    assert.match(sys, /ตีห้า ↔ 5 AM/);
    assert.match(sys, /no "three knocks"/);
    assert.match(sys, /Code-switching: translate EN loanwords\/brands naturally/);
    assert.match(sys, /"สั่ง Grab ให้หน่อย", "saada mulle location"/);
    assert.match(sys, /Short 1–3 word replies/);
    assert.match(sys, /oota korra, jah sobib/);
  }

  assert.match(etToTh, /6b\. Estonian → Thai/);
  assert.doesNotMatch(enToTh, /Estonian → Thai/);
  assert.match(thToEt, /6\. For Estonian output, speak idiomatic native Estonian \(never Finnish\), colloquial; use sina/);
  assert.match(enToTh, /never speak English/);
  assert.match(etToTh, /never speak Estonian/);
  assert.match(thToEn, /never speak Thai/);
  // To-partner prompts must stay free of Thai pronoun/particle priming while keeping Thai time decoding.
  assert.doesNotMatch(thToEn, /เค้า\/เธอ|คุณ\/ฉัน|ครับ\/ค่ะ/);
  assert.doesNotMatch(thToEt, /เค้า\/เธอ|คุณ\/ฉัน|ครับ\/ค่ะ/);
});

test('Estonian short quick replies survive Auto Live noise filtering and fi/en Latin tags do not inflate thirdLangRatio', () => {
  for (const phrase of [
    'mis',
    'kus',
    'kes',
    'oota',
    'palun',
    'halba',
    'ei tea',
    'mhm',
    'noh',
  ]) {
    assert.equal(
      isLowConfidenceAutoNoiseFragment(
        { avgConfidence: 0.42 },
        'auto',
        phrase,
        { partnerLang: 'et' }
      ),
      false,
      `Expected ET quick reply "${phrase}" to survive`
    );
  }
  // Also accepts partnerLang as a positional argument or standalone option.
  assert.equal(
    isLowConfidenceAutoNoiseFragment(
      { avgConfidence: 0.42 },
      'auto',
      'palun',
      'et'
    ),
    false
  );
  assert.equal(
    isLowConfidenceAutoNoiseFragment(
      { avgConfidence: 0.42 },
      'auto',
      'palun',
      undefined,
      'et'
    ),
    false
  );

  // Latin Estonian with fi/en tags and thirdLangRatio=1 must not be dropped.
  assert.equal(
    isLowConfidenceAutoNoiseFragment(
      { avgConfidence: 0.55, thirdLangRatio: 1 },
      'auto',
      'Tere hommikust, kas sa tuled täna?',
      { partnerLang: 'et' }
    ),
    false
  );
  // Explicit non-exempt third language tokens still trigger the ratio gate.
  assert.equal(
    isLowConfidenceAutoNoiseFragment(
      {
        avgConfidence: 0.55,
        thirdLangRatio: 1,
        tokens: [{ text: 'Gracias amigo', language: 'es' }],
      },
      'auto',
      'Gracias amigo',
      { partnerLang: 'et' }
    ),
    true
  );
  // Non-Latin foreign script without a tokens array still drops in ET mode.
  assert.equal(
    isLowConfidenceAutoNoiseFragment(
      { avgConfidence: 0.55, thirdLangRatio: 1 },
      'auto',
      'Привет как дела',
      { partnerLang: 'et' }
    ),
    true
  );
  // Default partnerLang remains 'en' and still drops high thirdLangRatio low-conf turns.
  assert.equal(
    isLowConfidenceAutoNoiseFragment(
      { avgConfidence: 0.55, thirdLangRatio: 1 },
      'auto',
      'Some foreign phrase here',
      { partnerLang: 'en' }
    ),
    true
  );

  const asm = new SonioxLiveTurnAssembler('auto', 'et');
  const fiRes = asm.pushMessage({
    tokens: [
      { text: 'Tere ', is_final: true, language: 'fi', confidence: 0.9 },
      { text: 'hommikust', is_final: true, language: 'fi', confidence: 0.9 },
      { text: '<end>', is_final: true },
    ],
  });
  assert.ok(fiRes.completedTurn);
  assert.equal(fiRes.completedTurn.detectedLangHint, 'et');
  assert.equal(fiRes.completedTurn.tokens?.[0]?.language, 'et');
  assert.equal(fiRes.completedTurn.thirdLangRatio, undefined);

  const enRes = asm.pushMessage({
    tokens: [
      { text: 'Bolt ', is_final: true, language: 'en', confidence: 0.9 },
      { text: 'tuleb', is_final: true, language: 'en', confidence: 0.9 },
      { text: '<end>', is_final: true },
    ],
  });
  assert.ok(enRes.completedTurn);
  assert.equal(enRes.completedTurn.thirdLangRatio, undefined);

  const esRes = asm.pushMessage({
    tokens: [
      { text: 'Gracias ', is_final: true, language: 'es', confidence: 0.9 },
      { text: 'amigo', is_final: true, language: 'es', confidence: 0.9 },
      { text: '<end>', is_final: true },
    ],
  });
  assert.ok(esRes.completedTurn);
  assert.equal(esRes.completedTurn.thirdLangRatio, 1);
});

test('buildSonioxLiveStartConfig resolves effective register/particle and includes speaker_gender/relationship_preset context', () => {
  const untouchedDefault = {
    register: 'casual' as const,
    politeParticle: 'none' as const,
    customGlossary: {},
  };
  const coupleCfg = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    partnerProfile: untouchedDefault,
  });
  const coupleGeneral = coupleCfg.context?.general ?? [];
  assert.ok(
    coupleGeneral.some((g) => g.key === 'register' && g.value === 'couple')
  );
  assert.equal(
    coupleGeneral.some(
      (g) => g.key === 'polite_particle' && g.value === 'none'
    ),
    false
  );

  const serviceCfg = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'et',
    turnMode: 'auto',
    tone: 'couple',
    speakerGender: 'male',
    partnerProfile: {
      ...untouchedDefault,
      relationshipPreset: 'service',
    },
  });
  const serviceGeneral = serviceCfg.context?.general ?? [];
  assert.ok(
    serviceGeneral.some((g) => g.key === 'register' && g.value === 'polite')
  );
  assert.ok(
    serviceGeneral.some(
      (g) => g.key === 'polite_particle' && g.value === 'khrap'
    )
  );
  assert.ok(
    serviceGeneral.some(
      (g) => g.key === 'speaker_gender' && g.value === 'male'
    )
  );
  assert.ok(
    serviceGeneral.some(
      (g) => g.key === 'relationship_preset' && g.value === 'service'
    )
  );

  const explicitCasual = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'casual',
    partnerProfile: untouchedDefault,
  });
  const casualGeneral = explicitCasual.context?.general ?? [];
  assert.ok(
    casualGeneral.some((g) => g.key === 'register' && g.value === 'casual')
  );
  assert.ok(
    casualGeneral.some(
      (g) => g.key === 'polite_particle' && g.value === 'none'
    )
  );
});

test('resolveSonioxTurnLanguages, resolveLaneAwareTurnLanguages, and assembler calibration stop coercing explicit third-language tags and Thai loanwords', () => {
  assert.deepEqual(
    resolveSonioxTurnLanguages({
      text: 'I think so',
      direction: 'auto',
      partnerLang: 'et',
      detectedLangHint: 'en',
    }),
    { sourceLang: 'en', targetLang: 'th' }
  );
  assert.deepEqual(
    resolveSonioxTurnLanguages({
      text: 'Tere hommikust',
      direction: 'auto',
      partnerLang: 'en',
      detectedLangHint: 'et',
    }),
    { sourceLang: 'et', targetLang: 'th' }
  );
  assert.deepEqual(
    resolveSonioxTurnLanguages({
      text: 'กินข้าวหรือยังคะ',
      direction: 'auto',
      partnerLang: 'en',
      detectedLangHint: 'en',
    }),
    { sourceLang: 'th', targetLang: 'en' }
  );

  for (const loanword of ['OK', 'Grab', 'LINE', 'Shopee', 'Central', 'coffee']) {
    assert.deepEqual(
      resolveLaneAwareTurnLanguages({
        text: loanword,
        lane: 'th',
        direction: 'auto',
        partnerLang: 'en',
      }),
      { sourceLang: 'th', targetLang: 'en' },
      `Expected Thai-lane loanword "${loanword}" to stay th -> en`
    );
  }
  assert.deepEqual(
    resolveLaneAwareTurnLanguages({
      text: 'Shopee',
      lane: 'th',
      direction: 'auto',
      partnerLang: 'et',
    }),
    { sourceLang: 'th', targetLang: 'et' }
  );
  assert.deepEqual(
    resolveLaneAwareTurnLanguages({
      text: 'I want to go home now',
      lane: 'th',
      direction: 'auto',
      partnerLang: 'en',
    }),
    { sourceLang: 'en', targetLang: 'th' }
  );

  const asm = new SonioxLiveTurnAssembler('auto', 'en');
  const res = asm.pushMessage({
    tokens: [
      { text: 'Xin chào', is_final: true, language: 'vi', confidence: 0.95 },
      { text: '<end>', is_final: true },
    ],
  });
  const turn = res.completedTurn;
  assert.ok(turn);
  assert.equal(turn.tokens?.[0]?.language, 'vi');
  const expectedVi = calibrateTokenConfidence(0.95, 'vi');
  const expectedEn = calibrateTokenConfidence(0.95, 'en');
  assert.notEqual(expectedVi, expectedEn);
  assert.ok(
    Math.abs((turn.tokens?.[0]?.calibratedConfidence ?? 0) - expectedVi) < 1e-9
  );
  assert.equal(turn.detectedLangHint, 'vi');
});

test('Thai question restoration, terminal particle coalescing, and quick replies cover expanded colloquial particles', () => {
  for (const [input, expected] of [
    ['ไปป่ะ', 'ไปป่ะ?'],
    ['ไปหรอ', 'ไปหรอ?'],
    ['ไปหรือ', 'ไปหรือ?'],
    ['ไปรึ', 'ไปรึ?'],
    ['กินข้าวยัง', 'กินข้าวยัง?'],
    ['นั่นใคร', 'นั่นใคร?'],
    ['อันไหนดี', 'อันไหนดี?'],
    ['จะไปเมื่อไร', 'จะไปเมื่อไร?'],
  ] as const) {
    assert.equal(restoreMissingQuestionMark(input, 'th'), expected);
  }

  for (const terminal of ['คุณกินข้าวหรือยัง', 'ไปกันป่ะ', 'กินข้าวรึยัง', 'ไปแล้วยัง']) {
    assert.equal(
      resolveAutoTurnCoalesceDelayMs({
        text: terminal,
        turnMode: 'auto',
        reason: 'endpoint',
      }),
      0,
      `Expected terminal phrase "${terminal}" to dispatch immediately`
    );
  }

  for (const phrase of [
    'สวัสดี',
    'สวัสดีครับ',
    'สวัสดีค่ะ',
    'ได้ครับ',
    'ได้ค่ะ',
    'ไม่เป็นไรครับ',
    'ไม่เป็นไรค่ะ',
    'ขอบคุณครับ',
    'ขอบคุณค่ะ',
    'ขอบคุณนะครับ',
    'ขอบคุณนะคะ',
    'โอเคเลย',
    'ป่ะ',
    'เดี๋ยวนะ',
    'ได้ไหม',
    'ถูกต้อง',
  ]) {
    assert.equal(
      isLowConfidenceAutoNoiseFragment({ avgConfidence: 0.35 }, 'auto', phrase),
      false,
      `Expected Thai quick reply "${phrase}" to survive at 0.35`
    );
  }
});

test('extractStreamingTtsChunk never splits before Thai ะ/า/ๆ continuation marks', () => {
  const prefix = 'ก'.repeat(47);
  for (const [tail, expectedEmit, expectedRemainder] of [
    [`ด\u0E30ไป`, `${prefix}ด\u0E30`, 'ไป'],
    [`ด\u0E32มาก`, `${prefix}ด\u0E32`, 'มาก'],
    [`ด\u0E46มาก`, `${prefix}ด\u0E46`, 'มาก'],
  ] as const) {
    const split = extractStreamingTtsChunk(`${prefix}${tail}`, 'th');
    assert.equal(split.emit, expectedEmit);
    assert.equal(split.remainder, expectedRemainder);
  }
});

test('buildSonioxLiveStartConfig clamps idle/endpoint tuning, caps terms at 48, bounds custom glossary at 24, and resolves scene/profile combinations', () => {
  // idle_timeout_ms is always pinned to 20000 regardless of requested finite/non-finite values.
  for (const idleTimeoutMs of [
    0,
    1000,
    19999,
    20000,
    25000,
    100000,
    -5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ]) {
    const cfg = buildSonioxLiveStartConfig({
      direction: 'auto',
      partnerLang: 'en',
      turnMode: 'auto',
      tone: 'couple',
      idleTimeoutMs,
    });
    assert.equal(cfg.idle_timeout_ms, 20000);
  }

  const clamped = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    pausePacing: 'relaxed',
    maxEndpointDelayMs: 100,
    endpointLatencyAdjustmentLevel: 9,
    endpointSensitivity: -9,
    enableAgentTextInput: false,
    enableReconnect: false,
  });
  assert.equal(clamped.max_endpoint_delay_ms, 500);
  assert.equal(clamped.endpoint_latency_adjustment_level, 3);
  assert.equal(clamped.endpoint_sensitivity, -1);
  assert.equal(clamped.enable_agent_text_input, false);
  assert.equal(clamped.enable_reconnect, false);

  const clampedHigh = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'et',
    turnMode: 'auto',
    tone: 'polite',
    maxEndpointDelayMs: 9999,
    endpointLatencyAdjustmentLevel: -4,
    endpointSensitivity: 7,
  });
  assert.equal(clampedHigh.max_endpoint_delay_ms, 3000);
  assert.equal(clampedHigh.endpoint_latency_adjustment_level, 0);
  assert.equal(clampedHigh.endpoint_sensitivity, 1);

  const relaxedDefault = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    pausePacing: 'relaxed',
    maxEndpointDelayMs: Number.NaN,
  });
  assert.equal(relaxedDefault.max_endpoint_delay_ms, SONIOX_MAX_ENDPOINT_DELAY_RELAXED_MS);
  const normalDefault = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    maxEndpointDelayMs: Number.NaN,
  });
  assert.equal(normalDefault.max_endpoint_delay_ms, SONIOX_MAX_ENDPOINT_DELAY_MS);

  // Manual mode omits endpoint tuning fields even when supplied, while idle timeout stays pinned.
  const manual = buildSonioxLiveStartConfig({
    direction: 'en-to-th',
    partnerLang: 'en',
    turnMode: 'manual',
    tone: 'couple',
    idleTimeoutMs: 1000,
    maxEndpointDelayMs: 500,
    endpointLatencyAdjustmentLevel: 2,
    endpointSensitivity: 0.5,
  });
  assert.equal(manual.idle_timeout_ms, 20000);
  assert.equal(manual.max_endpoint_delay_ms, undefined);
  assert.equal(manual.endpoint_latency_adjustment_level, undefined);
  assert.equal(manual.endpoint_sensitivity, undefined);

  // 48-term cap: 2 names + 40 speaker-memory vocab terms fill indices 0..41, then first 6 glossary terms.
  const vocab = Array.from(
    { length: 40 },
    (_, i) => `VocabTerm${String(i).padStart(2, '0')}`
  );
  const glossary = Array.from(
    { length: 32 },
    (_, i) => `Gloss${String(i).padStart(2, '0')}`
  ).join(',');
  const cappedTerms = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
    speakerMemory: { vocabulary: vocab, corrections: [] },
    sessionGlossary: glossary,
  });
  const terms = cappedTerms.context?.terms ?? [];
  assert.equal(terms.length, SONIOX_CONTEXT_MAX_TERMS);
  assert.deepEqual(terms.slice(0, 2), ['Sten', 'Ploy']);
  assert.equal(terms[2], 'VocabTerm00');
  assert.equal(terms[41], 'VocabTerm39');
  assert.equal(terms[42], 'Gloss00');
  assert.equal(terms[47], 'Gloss05');
  assert.equal(terms.includes('Gloss06'), false);

  // Deduplication is case-insensitive across names + glossary; single-char names are skipped.
  const dedup = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    enSpeakerName: 'a',
    thSpeakerName: ' STEN ',
    sessionGlossary: 'sten, Sten,  x ,Valid, valid',
  });
  assert.deepEqual(dedup.context?.terms, ['STEN', 'Valid']);

  // customGlossary: deterministic insertion order, whitespace cleanup, 80-char trimming, 24-item cap.
  const customGlossary: Record<string, string> = {
    '   ': 'ignored',
    ignoredBlankTarget: '   ',
    [`  ${'S'.repeat(90)}  `]: `  ${'T'.repeat(90)}\n`,
  };
  for (let i = 1; i <= 26; i++) {
    customGlossary[`src${String(i).padStart(2, '0')}`] = `  target   ${i}  `;
  }
  const glossaryCfg = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    partnerProfile: {
      register: 'casual',
      politeParticle: 'none',
      customGlossary,
    },
  });
  const translationTerms = glossaryCfg.context?.translation_terms ?? [];
  assert.equal(translationTerms.length, 24);
  assert.deepEqual(translationTerms[0], {
    source: 'S'.repeat(80),
    target: 'T'.repeat(80),
  });
  assert.deepEqual(translationTerms[1], { source: 'src01', target: 'target 1' });
  assert.deepEqual(translationTerms[23], { source: 'src23', target: 'target 23' });
  assert.equal(translationTerms[24], undefined);
  assert.equal(
    translationTerms.some((entry) => entry.source === 'src24'),
    false
  );

  // Scene presets: everyday omits scene key; every other preset adds both scene + domain guidance.
  const everyday = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    scenePreset: 'everyday',
  });
  assert.equal(
    everyday.context?.general?.some((g) => g.key === 'scene'),
    false
  );
  for (const scene of ['dining', 'travel', 'medical', 'work'] as const) {
    const cfg = buildSonioxLiveStartConfig({
      direction: 'auto',
      partnerLang: 'en',
      turnMode: 'auto',
      tone: 'couple',
      scenePreset: scene,
    });
    assert.equal(
      cfg.context?.general?.some((g) => g.key === 'scene' && g.value === scene),
      true
    );
    assert.ok(
      cfg.context?.general?.some(
        (g) => g.key === 'domain' && g.value !== 'everyday spoken conversation'
      )
    );
  }

  // Service profile + female gender resolves polite register + ค่ะ particle; explicit relationshipPreset wins.
  const serviceFemale = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    speakerGender: 'female',
    partnerProfile: {
      register: 'casual',
      politeParticle: 'none',
      customGlossary: {},
      relationshipPreset: 'service',
    },
  });
  const serviceGeneral = serviceFemale.context?.general ?? [];
  assert.ok(serviceGeneral.some((g) => g.key === 'register' && g.value === 'polite'));
  assert.ok(serviceGeneral.some((g) => g.key === 'polite_particle' && g.value === 'kha'));
  assert.ok(serviceGeneral.some((g) => g.key === 'speaker_gender' && g.value === 'female'));
  assert.ok(serviceGeneral.some((g) => g.key === 'relationship_preset' && g.value === 'service'));

  const overridden = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    relationshipPreset: 'elder',
    partnerProfile: {
      register: 'casual',
      politeParticle: 'none',
      customGlossary: {},
      relationshipPreset: 'service',
    },
  });
  const overriddenGeneral = overridden.context?.general ?? [];
  assert.ok(overriddenGeneral.some((g) => g.key === 'register' && g.value === 'polite'));
  assert.ok(overriddenGeneral.some((g) => g.key === 'relationship_preset' && g.value === 'elder'));
  assert.equal(
    overriddenGeneral.some((g) => g.key === 'polite_particle'),
    false
  );
  assert.equal(
    overriddenGeneral.some((g) => g.key === 'speaker_gender'),
    false
  );
});

test('SonioxLiveTurnAssembler splits speaker_change with provisional tokens, persists activeFinalizedSpeaker, and resolves language-weight ties by insertion order', () => {
  const asm = new SonioxLiveTurnAssembler('auto', 'en', {
    splitOnSpeakerChange: true,
  });
  const f1 = asm.pushMessage({
    tokens: [
      { text: 'Hello ', is_final: true, language: 'en', speaker: '1' },
    ],
  });
  assert.equal(f1.completedTurn, null);
  assert.equal(f1.inputDelta, 'Hello ');

  // Provisional speaker-2 token then finalized speaker-2 token: speaker change flushes speaker 1,
  // and the provisional segment is carried into the boundary activeSpeechText snapshot.
  const f2 = asm.pushMessage({
    tokens: [
      { text: 'wait', is_final: false, language: 'en', speaker: '2' },
      { text: 'Sure', is_final: true, language: 'en', speaker: '2' },
    ],
  });
  assert.equal(f2.completedTurn?.text, 'Hello');
  assert.equal(f2.completedTurn?.reason, 'speaker_change');
  assert.equal(f2.completedTurn?.speaker, '1');
  assert.equal(f2.completedTurn?.unemittedInputDelta, undefined);
  assert.equal(f2.inputDelta, '');
  assert.equal(f2.postCompleteInputDelta, 'Sure');
  assert.equal(f2.activeSpeechText, 'Hello wait');
  assert.equal(f2.hasActiveSpeechTokens, true);

  const f3 = asm.pushMessage({
    tokens: [{ text: '<end>', is_final: true }],
  });
  assert.equal(f3.completedTurn?.text, 'Sure');
  assert.equal(f3.completedTurn?.speaker, '2');

  // After completion activeFinalizedSpeaker is cleared, so untagged next speech has no speaker.
  const f4 = asm.pushMessage({
    tokens: [
      { text: 'Bye', is_final: true, language: 'en' },
      { text: ' there', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(f4.completedTurn?.text, 'Bye there');
  assert.equal(f4.completedTurn?.speaker, undefined);

  // activeFinalizedSpeaker persists across frames until a boundary completes the turn.
  const persist = new SonioxLiveTurnAssembler('auto', 'en', {
    splitOnSpeakerChange: true,
  });
  persist.pushMessage({
    tokens: [{ text: 'Tere', is_final: true, language: 'et', speaker: '1' }],
  });
  const persistedTurn = persist.pushMessage({
    tokens: [
      { text: ' hommikust', is_final: true, language: 'et' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(persistedTurn.completedTurn?.text, 'Tere hommikust');
  assert.equal(persistedTurn.completedTurn?.speaker, '1');

  // Punctuation-only final token with another speaker does not trigger a split.
  const punct = new SonioxLiveTurnAssembler('auto', 'en', {
    splitOnSpeakerChange: true,
  });
  punct.pushMessage({
    tokens: [{ text: 'Hello ', is_final: true, language: 'en', speaker: '1' }],
  });
  const punctRes = punct.pushMessage({
    tokens: [
      { text: '...', is_final: true, language: 'en', speaker: '2' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(punctRes.completedTurn?.reason, 'endpoint');
  assert.equal(punctRes.completedTurn?.text, 'Hello ...');
  assert.equal(punctRes.completedTurn?.speaker, '1');

  // Equal language weights pick the first inserted key (strict > comparison in weight scan).
  const tie = new SonioxLiveTurnAssembler('auto', 'en');
  const firstWins = tie.pushMessage({
    tokens: [
      { text: 'hi', is_final: true, language: 'en' },
      { text: 'ไป', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(firstWins.completedTurn?.detectedLangHint, 'en');
  const secondWins = tie.pushMessage({
    tokens: [
      { text: 'ไป', is_final: true, language: 'th' },
      { text: 'hi', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(secondWins.completedTurn?.detectedLangHint, 'th');
});

test('resolveAutoTurnCoalesceDelayMs period-stripping and relaxed branches, plus merge token reconstruction, uncertainSpans fallback, and speaking-rate duration override', () => {
  // Period-stripped trailing number still holds 750ms; Thai connector period still holds 800ms.
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'It costs 500.',
      turnMode: 'auto',
      reason: 'endpoint',
    }),
    AUTO_TURN_COALESCE_NUMBER_MS
  );
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'ราคา 500.',
      turnMode: 'auto',
      reason: 'endpoint',
    }),
    AUTO_TURN_COALESCE_NUMBER_MS
  );
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'ไปกินข้าวก็เลย.',
      turnMode: 'auto',
      reason: 'endpoint',
    }),
    AUTO_TURN_COALESCE_CONNECTOR_MS
  );
  // Completed period/terminal sentences stay 0 even with trailing number unit present.
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'It costs 500 baht.',
      turnMode: 'auto',
      reason: 'endpoint',
    }),
    0
  );
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'ไปกินข้าวแล้วนะ.',
      turnMode: 'auto',
      reason: 'endpoint',
    }),
    0
  );

  // Relaxed very-short unpunctuated fragment grace vs normal 0; labels/questions/short Thai exceptions.
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'coffee please',
      turnMode: 'auto',
      reason: 'endpoint',
    }),
    0
  );
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'coffee please',
      turnMode: 'auto',
      reason: 'endpoint',
      pausePacing: 'relaxed',
    }),
    AUTO_TURN_COALESCE_BILINGUAL_GRACE_RELAXED_MS
  );
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'coffee please now more',
      turnMode: 'auto',
      reason: 'endpoint',
      pausePacing: 'relaxed',
    }),
    0
  );
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'ไปไหน',
      turnMode: 'auto',
      reason: 'endpoint',
      pausePacing: 'relaxed',
    }),
    AUTO_TURN_COALESCE_BILINGUAL_GRACE_RELAXED_MS
  );
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'Plan A',
      turnMode: 'auto',
      reason: 'endpoint',
      pausePacing: 'relaxed',
    }),
    0
  );
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'Kas sa tahad seda',
      turnMode: 'auto',
      reason: 'endpoint',
      pausePacing: 'relaxed',
    }),
    0
  );
  // Custom tuning: zero connector/number/grace overrides, and maxMerges=0 short-circuits everything.
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'I want to go because',
      turnMode: 'auto',
      reason: 'endpoint',
      tuning: { connectorMs: 0 },
    }),
    0
  );
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'It costs 500',
      turnMode: 'auto',
      reason: 'endpoint',
      tuning: { numberMs: 0 },
    }),
    0
  );
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'coffee please',
      turnMode: 'auto',
      reason: 'endpoint',
      pausePacing: 'relaxed',
      tuning: { bilingualGraceMs: 0 },
    }),
    0
  );
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'I want to go because',
      turnMode: 'auto',
      reason: 'endpoint',
      tuning: { maxMerges: 0 },
    }),
    0
  );
  // Non-finite custom tuning falls back to defaults.
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'I want to go because',
      turnMode: 'auto',
      reason: 'endpoint',
      tuning: { connectorMs: Number.NaN },
    }),
    AUTO_TURN_COALESCE_CONNECTOR_MS
  );

  // Merged token reconstruction strips trailing period from last token, inserts separator token,
  // recomputes weighted confidences, and overrides durationMs with speaking-rate duration.
  const merged = mergeCompletedSonioxTurns(
    {
      text: 'I want coffee.',
      detectedLangHint: 'en',
      tokens: [
        {
          text: 'I want ',
          rawConfidence: 0.7,
          calibratedConfidence: 0.6,
          startMs: 0,
          endMs: 500,
          language: 'en',
        },
        {
          text: 'coffee.',
          rawConfidence: 0.7,
          calibratedConfidence: 0.6,
          startMs: 500,
          endMs: 1000,
          language: 'en',
        },
      ],
      durationMs: 400,
      avgConfidence: 0.6,
      rawAvgConfidence: 0.7,
      minConfidence: 0.6,
      fallbackTranslation: ' First ',
      reason: 'endpoint',
    },
    {
      text: 'please now',
      detectedLangHint: 'en',
      tokens: [
        {
          text: 'please',
          rawConfidence: 0.9,
          calibratedConfidence: 0.85,
          startMs: 1100,
          endMs: 1300,
          language: 'en',
        },
      ],
      durationMs: 400,
      avgConfidence: 0.9,
      rawAvgConfidence: 0.9,
      minConfidence: 0.85,
      fallbackTranslation: 'Second',
      reason: 'endpoint',
    }
  );
  assert.equal(merged.text, 'I want coffee please now');
  // Merged tokens only reconstruct from supplied token lists (second list lacks " now"),
  // diverging from merged.text; lock that current behavior.
  assert.deepEqual(
    merged.tokens?.map((t) => t.text),
    ['I want ', 'coffee', ' ', 'please']
  );
  assert.equal(merged.fallbackTranslation, 'First Second');
  assert.equal(merged.minConfidence, 0.6);
  // w1=13 ('I want coffee'), w2=10 ('please now') -> weighted means.
  assert.ok(
    Math.abs((merged.avgConfidence ?? 0) - (0.6 * 13 + 0.9 * 10) / 23) < 1e-9
  );
  assert.ok(
    Math.abs((merged.rawAvgConfidence ?? 0) - (0.7 * 13 + 0.9 * 10) / 23) < 1e-9
  );
  // Rate spans 0..1300ms (4 words -> 185 wpm), overriding first+second durationMs 800.
  assert.equal(merged.durationMs, 1300);
  assert.equal(merged.speakingRateWpm, 185);

  // uncertainSpans fallback shifts second spans by firstText.length + separator and filters
  // first spans ending past the stripped period boundary.
  const spanMerged = mergeCompletedSonioxTurns(
    {
      text: 'I want coffee.',
      detectedLangHint: 'en',
      uncertainSpans: [
        { start: 0, end: 6, text: 'I want', confidence: 0.4 },
        { start: 7, end: 14, text: 'coffee.', confidence: 0.4 },
      ],
      reason: 'endpoint',
    },
    {
      text: 'please now',
      detectedLangHint: 'en',
      uncertainSpans: [
        { start: 0, end: 6, text: 'please', confidence: 0.5 },
      ],
      reason: 'endpoint',
    }
  );
  assert.equal(spanMerged.text, 'I want coffee please now');
  assert.equal(spanMerged.tokens, undefined);
  assert.deepEqual(spanMerged.uncertainSpans, [
    { start: 0, end: 6, text: 'I want', confidence: 0.4 },
    { start: 14, end: 20, text: 'please', confidence: 0.5 },
  ]);
});

function createLiveCoalescerProbe(opts?: {
  direction?: 'auto' | 'en-to-th' | 'th-to-en';
  partnerLang?: 'en' | 'et';
  turnMode?: 'auto' | 'manual';
}) {
  let nowMs = 0;
  let nextTimerId = 1;
  const timers = new Map<number, { fireAt: number; fn: () => void }>();
  const transcripts: Array<{ turnId: number; text: string }> = [];
  const provisionals: Array<{ turnId: number; text: string }> = [];
  const dispatched: Array<{ turnId: number; turn: CompletedSonioxTurn }> = [];
  const emptyCompleted: number[] = [];
  const assembler = new SonioxLiveTurnAssembler(opts?.turnMode ?? 'auto');
  const coalescer = new SonioxAutoTurnCoalescer({
    direction: opts?.direction ?? 'auto',
    partnerLang: opts?.partnerLang ?? 'en',
    turnMode: opts?.turnMode ?? 'auto',
    now: () => nowMs,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fireAt: nowMs + ms, fn });
      return id;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
    callbacks: {
      onInputTranscript: (text, turnId) => transcripts.push({ turnId, text }),
      onProvisionalTranscript: (text, turnId) =>
        provisionals.push({ turnId, text }),
      onDispatchTurn: (turn, turnId) => dispatched.push({ turnId, turn }),
      onEmptyTurnComplete: (turnId) => emptyCompleted.push(turnId),
      flushFinalizedContinuation: () => assembler.flushFinalizedNow(),
    },
  });
  const push = (msg: SonioxStreamMessage) => {
    coalescer.handleAssembleResult(assembler.pushMessage(msg));
  };
  return {
    assembler,
    coalescer,
    push,
    transcripts,
    provisionals,
    dispatched,
    emptyCompleted,
    activeTimerCount: () => timers.size,
  };
}

test('SonioxAutoTurnCoalescer handles multi-boundary additional turns, buffered opposite-language deltas, provisional clears, abortOnClose holds, and flushPendingNow continuations', () => {
  // 1. Multi-boundary burst: additionalCompletedTurns and postCompleteInputDelta dispatch in order.
  const burst = createLiveCoalescerProbe();
  burst.push({
    tokens: [
      { text: 'Hello', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
      { text: 'Second turn', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
      { text: 'Third', is_final: true, language: 'en' },
    ],
  });
  assert.deepEqual(
    burst.dispatched.map((d) => ({ turnId: d.turnId, text: d.turn.text })),
    [
      { turnId: 1, text: 'Hello' },
      { turnId: 2, text: 'Second turn' },
    ]
  );
  assert.deepEqual(
    burst.transcripts,
    [
      { turnId: 1, text: 'Hello' },
      { turnId: 2, text: 'Second turn' },
      { turnId: 3, text: 'Third' },
    ]
  );
  burst.push({ tokens: [{ text: '<end>', is_final: true }] });
  assert.deepEqual(
    burst.dispatched.map((d) => ({ turnId: d.turnId, text: d.turn.text })),
    [
      { turnId: 1, text: 'Hello' },
      { turnId: 2, text: 'Second turn' },
      { turnId: 3, text: 'Third' },
    ]
  );
  burst.coalescer.dispose();

  // 2. Undecided delta while held buffers; opposite-language completion splits held turn
  //    and replays buffered deltas under a fresh turnId before streaming the opposite speech.
  const buffered = createLiveCoalescerProbe();
  buffered.push({
    tokens: [
      { text: 'I want to go because', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(buffered.coalescer.hasPendingHold(), true);
  buffered.push({
    tokens: [{ text: '500', is_final: true }],
  });
  assert.deepEqual(buffered.transcripts, [
    { turnId: 1, text: 'I want to go because' },
  ]);
  buffered.push({
    tokens: [
      { text: 'ไปกินข้าว', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.deepEqual(buffered.transcripts, [
    { turnId: 1, text: 'I want to go because' },
    { turnId: 2, text: '500' },
    { turnId: 2, text: 'ไปกินข้าว' },
  ]);
  assert.deepEqual(
    buffered.dispatched.map((d) => ({ turnId: d.turnId, text: d.turn.text })),
    [
      { turnId: 1, text: 'I want to go because' },
      { turnId: 2, text: '500ไปกินข้าว' },
    ]
  );
  buffered.coalescer.dispose();

  // 3. Provisional clear paths: empty string clears once only when not ack/input; ack or
  //    inputDelta suppresses the clear and inputDelta also resets active provisional id.
  const provisional = createLiveCoalescerProbe();
  provisional.coalescer.handleAssembleResult({
    inputDelta: '',
    provisionalText: 'hel',
    completedTurn: null,
    receivedFinalizeAck: false,
    hasActiveSpeechTokens: false,
  });
  provisional.coalescer.handleAssembleResult({
    inputDelta: '',
    provisionalText: '',
    completedTurn: null,
    receivedFinalizeAck: true,
    hasActiveSpeechTokens: false,
  });
  assert.deepEqual(provisional.provisionals, [
    { turnId: 1, text: 'hel' },
  ]);
  provisional.coalescer.handleAssembleResult({
    inputDelta: 'hello',
    provisionalText: '',
    completedTurn: null,
    receivedFinalizeAck: false,
    hasActiveSpeechTokens: true,
  });
  provisional.coalescer.handleAssembleResult({
    inputDelta: '',
    provisionalText: '',
    completedTurn: null,
    receivedFinalizeAck: false,
    hasActiveSpeechTokens: false,
  });
  assert.deepEqual(provisional.provisionals, [
    { turnId: 1, text: 'hel' },
  ]);
  provisional.coalescer.dispose();

  // 4. abortOnClose on a held pending turn settles exactly once (held turnId == active turnId).
  const heldAbort = createLiveCoalescerProbe();
  heldAbort.push({
    tokens: [
      { text: 'I want to go because', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(heldAbort.coalescer.hasPendingHold(), true);
  heldAbort.coalescer.abortOnClose();
  assert.deepEqual(heldAbort.emptyCompleted, [1]);
  heldAbort.coalescer.abortOnClose();
  assert.deepEqual(heldAbort.emptyCompleted, [1]);

  // Provisional-only active ASR turn also settles once on abortOnClose.
  const provAbort = createLiveCoalescerProbe();
  provAbort.coalescer.handleAssembleResult({
    inputDelta: '',
    provisionalText: 'คอ',
    completedTurn: null,
    receivedFinalizeAck: false,
    hasActiveSpeechTokens: false,
  });
  provAbort.coalescer.abortOnClose();
  assert.deepEqual(provAbort.emptyCompleted, [1]);

  // 5. flushPendingNow with no pending is a no-op; without continuation dispatches held turn.
  const flushNoop = createLiveCoalescerProbe();
  flushNoop.coalescer.flushPendingNow();
  assert.equal(flushNoop.dispatched.length, 0);
  const flushPlain = createLiveCoalescerProbe();
  flushPlain.push({
    tokens: [
      { text: 'I want to go because', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  flushPlain.coalescer.flushPendingNow();
  assert.equal(flushPlain.coalescer.hasPendingHold(), false);
  assert.equal(flushPlain.activeTimerCount(), 0);
  assert.deepEqual(
    flushPlain.dispatched.map((d) => ({ turnId: d.turnId, text: d.turn.text })),
    [{ turnId: 1, text: 'I want to go because' }]
  );

  // flushPendingNow with finalized continuation merges continuation into held turn instead of
  // dispatching the unfinished held fragment alone.
  const flushWithCont = createLiveCoalescerProbe();
  flushWithCont.push({
    tokens: [
      { text: 'I want to go because', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  flushWithCont.push({
    tokens: [{ text: 'we should go', is_final: true, language: 'en' }],
  });
  assert.equal(flushWithCont.coalescer.hasPendingHold(), true);
  flushWithCont.coalescer.flushPendingNow();
  assert.equal(flushWithCont.coalescer.hasPendingHold(), false);
  assert.deepEqual(flushWithCont.dispatched.map((d) => ({ turnId: d.turnId, text: d.turn.text })), [
    { turnId: 1, text: 'I want to go because we should go' },
  ]);
  flushWithCont.coalescer.dispose();
});

test('SonioxSessionContextTracker bounds/seed/getRecent edge cases and prompt uncertain-span/context sanitization boundaries', () => {
  // Tracker constructor maxTurns floors to >=1; seed keeps last valid turns, sanitizes labels,
  // trims text to 200 chars; live push locks out future seeds.
  const tracker = new SonioxSessionContextTracker(undefined, 0);
  assert.equal(
    tracker.seed([
      {
        speaker: 'en',
        originalText: '(Spoken turn)',
        translatedText: 'skip',
      },
      {
        speaker: 'en',
        originalText: `  ${'A'.repeat(210)}  `,
        translatedText: '  tr  ',
        speakerLabel: '[Speaker]\u0007\t1\nName',
      },
      {
        speaker: 'th',
        originalText: 'Second',
        translatedText: 'สอง',
        speakerLabel: '   ',
      },
    ]),
    true
  );
  const seeded = tracker.getRecent(10);
  // maxTurns=0 clamps to 1, so seed keeps only the LAST valid turn ("Second").
  assert.equal(seeded.length, 1);
  assert.deepEqual(seeded[0], {
    speaker: 'th',
    originalText: 'Second',
    translatedText: 'สอง',
  });

  // A fresh tracker with maxTurns=4 exercises label sanitization/200-char caps.
  const tracker4 = new SonioxSessionContextTracker(undefined, 4);
  assert.equal(
    tracker4.seed([
      {
        speaker: 'en',
        originalText: `  ${'A'.repeat(210)}  `,
        translatedText: '  tr  ',
        speakerLabel: '[Speaker]\u0007\t1\nName',
      },
    ]),
    true
  );
  assert.deepEqual(tracker4.getRecent(4), [
    {
      speaker: 'en',
      originalText: 'A'.repeat(200),
      translatedText: 'tr',
      speakerLabel: 'Speaker 1 Name',
    },
  ]);
  assert.equal(tracker4.seed([{ speaker: 'th', originalText: 'x', translatedText: 'y' }]), true);
  assert.equal(
    tracker4.push({ speaker: 'th', originalText: 'Turn', translatedText: 'เทิร์น' }, 'Marko'),
    true
  );
  // Pushing turns locks out seed forever.
  assert.equal(
    tracker4.seed([{ speaker: 'en', originalText: 'Stale', translatedText: 'เก่า' }]),
    false
  );
  // Explicit empty string speakerLabel override suppresses the turn's own speakerLabel.
  tracker4.push({
    speaker: 'en',
    originalText: 'NoLabel',
    translatedText: 'ไม่มีชื่อ',
    speakerLabel: 'Marko',
  }, '');
  const recentAll = tracker4.getRecent(10);
  assert.equal(recentAll.length, 3);
  assert.equal(recentAll[2]?.speakerLabel, undefined);

  // getRecent edge limits: 0/-1 -> []; NaN/Infinity coerce to slice(0) returning all.
  assert.deepEqual(tracker4.getRecent(0), []);
  assert.deepEqual(tracker4.getRecent(-1), []);
  assert.equal(tracker4.getRecent(Number.NaN).length, 3);
  assert.equal(tracker4.getRecent(Number.POSITIVE_INFINITY).length, 3);
  assert.deepEqual(tracker4.getRecent(1), [recentAll[2]]);
  // Returned entries are copies; mutating them does not alter stored context.
  recentAll[0]!.originalText = 'mutated';
  assert.notEqual(tracker4.getRecent(10)[0]?.originalText, 'mutated');

  // Uncertain-span markup: sort, skip overlapping/out-of-range/non-integer/whitespace spans,
  // and sanitize angle/bracket/newline markers length-preservingly.
  const markupPrompt = buildSonioxToGeminiLiveTurnPrompt({
    text: 'abcdef ghij',
    sourceLang: 'en',
    targetLang: 'th',
    tone: 'couple',
    speakerGender: 'neutral',
    uncertainSpans: [
      { start: 7, end: 10, text: 'ghi', confidence: 0.4 },
      { start: 2, end: 5, text: 'cde', confidence: 0.4 },
      { start: 0, end: 3, text: 'abc', confidence: 0.4 },
      { start: 5, end: 99, text: 'overflow', confidence: 0.4 },
      { start: 5, end: 4, text: 'reversed', confidence: 0.4 },
      { start: -1, end: 2, text: 'negative', confidence: 0.4 },
      { start: 1.5, end: 3, text: 'fraction', confidence: 0.4 },
      { start: 6, end: 7, text: ' ', confidence: 0.4 },
      { start: 10, end: 11, text: 'j', confidence: 0.4 },
    ],
  });
  assert.match(
    markupPrompt,
    /<source_utterance lang="en" target="th"><uncertain>abc<\/uncertain>def <uncertain>ghi<\/uncertain><uncertain>j<\/uncertain><\/source_utterance>/
  );

  const sanitizedPrompt = buildSonioxToGeminiLiveTurnPrompt({
    text: '<tag> [x]\n y',
    sourceLang: 'en',
    targetLang: 'th',
    tone: 'couple',
    speakerGender: 'neutral',
    uncertainSpans: [{ start: 0, end: 0, text: '', confidence: 0 }],
  });
  assert.match(
    sanitizedPrompt,
    /<source_utterance lang="en" target="th">‹tag› \(x\) y<\/source_utterance>/
  );

  // Gender/gathering/neutral header branches and non-Thai label formatting.
  const gatheringMalePolite = buildSonioxToGeminiLiveTurnPrompt({
    text: 'Hi',
    sourceLang: 'en',
    targetLang: 'th',
    tone: 'polite',
    speakerGender: 'neutral',
    speakerGenderOverride: 'male',
    speakerLabel: '[Host]\u0007',
    gatheringMode: true,
  });
  assert.match(
    gatheringMalePolite,
    /\[Translate English -> Thai \| tone: polite \| speaker: Host, male \(ครับ\/นะครับ\)\]/
  );
  const gatheringCoupleFemale = buildSonioxToGeminiLiveTurnPrompt({
    text: 'Hi',
    sourceLang: 'en',
    targetLang: 'th',
    tone: 'couple',
    speakerGender: 'female',
    gatheringMode: true,
  });
  assert.match(
    gatheringCoupleFemale,
    /\[Translate English -> Thai \| tone: casual \| speaker: female \(casual\/polite ค่ะ\/คะ\/นะคะ or นะ\/เลย\)\]/
  );
  const gatheringNeutral = buildSonioxToGeminiLiveTurnPrompt({
    text: 'Hi',
    sourceLang: 'en',
    targetLang: 'th',
    tone: 'casual',
    speakerGender: 'neutral',
    gatheringMode: true,
  });
  assert.match(
    gatheringNeutral,
    /\[Translate English -> Thai \| tone: casual \| speaker: neutral \(natural Thai\)\]/
  );
  const nonGatheringPoliteNeutral = buildSonioxToGeminiLiveTurnPrompt({
    text: 'Hi',
    sourceLang: 'en',
    targetLang: 'th',
    tone: 'polite',
    speakerGender: 'neutral',
  });
  assert.match(
    nonGatheringPoliteNeutral,
    /\[Translate English -> Thai \| tone: polite \| speaker: neutral \(นะครับ\/นะคะ\)\]/
  );
  const nonGatheringCasualMaleLabel = buildSonioxToGeminiLiveTurnPrompt({
    text: 'Hi',
    sourceLang: 'en',
    targetLang: 'th',
    tone: 'casual',
    speakerGender: 'male',
    speakerLabel: 'Marko',
  });
  assert.match(
    nonGatheringCasualMaleLabel,
    /\[Translate English -> Thai \| tone: casual \| speaker: male \(casual นะ\/เลย\/อะ, no formal ครับ\) \| from: Marko\]/
  );
  const nonThaiLabel = buildSonioxToGeminiLiveTurnPrompt({
    text: 'Hi',
    sourceLang: 'th',
    targetLang: 'en',
    tone: 'couple',
    speakerGender: 'female',
    speakerLabel: 'Ploy',
  });
  assert.match(nonThaiLabel, /\[Translate Thai -> English \| tone: couple \| speaker: Ploy\]/);
  const nonThaiNoLabel = buildSonioxToGeminiLiveTurnPrompt({
    text: 'Hi',
    sourceLang: 'th',
    targetLang: 'en',
    tone: 'couple',
    speakerGender: 'female',
  });
  assert.match(nonThaiNoLabel, /\[Translate Thai -> English \| tone: couple\]/);

  // Context escaping/truncation boundaries, maxContextTurns clamp 0, and bracketed labels.
  const contextPrompt = buildSonioxToGeminiLiveTurnPrompt({
    text: 'Hi',
    sourceLang: 'en',
    targetLang: 'th',
    tone: 'couple',
    speakerGender: 'neutral',
    maxContextTurns: 1,
    recentContext: [
      { speaker: 'en', originalText: '(Spoken turn)', translatedText: 'skip' },
      {
        speaker: 'th',
        originalText: `  ${'A'.repeat(170)}  `,
        translatedText: `[B]`.repeat(100),
        speakerLabel: ' <Marko>\t\n',
      },
    ],
  });
  assert.match(
    contextPrompt,
    new RegExp(
      `- \\[Marko\\]: "${'A'.repeat(160)}" -> English: "${'B'.repeat(100)}"`
    )
  );
  const noContextPrompt = buildSonioxToGeminiLiveTurnPrompt({
    text: 'Hi',
    sourceLang: 'en',
    targetLang: 'th',
    tone: 'couple',
    speakerGender: 'neutral',
    maxContextTurns: 0,
    recentContext: [
      { speaker: 'en', originalText: 'Hello', translatedText: 'สวัสดี' },
    ],
  });
  assert.doesNotMatch(noContextPrompt, /<readonly_context>/);
});

test('extractStreamingTtsChunk custom thresholds/leading-vowel cut index and extractStreamingTtsGraphemeSafePrefix Thai boundaries', () => {
  // Break at exact minimum and exact lowest index.
  assert.deepEqual(extractStreamingTtsChunk('ab cd', 'en', { minBreakChars: 3 }), {
    emit: 'ab ',
    remainder: 'cd',
  });
  assert.deepEqual(extractStreamingTtsChunk('abc ', 'en', { minBreakChars: 4 }), {
    emit: 'abc ',
    remainder: '',
  });
  assert.deepEqual(extractStreamingTtsChunk('abc', 'en', { minBreakChars: 4 }), {
    emit: '',
    remainder: 'abc',
  });
  assert.deepEqual(extractStreamingTtsChunk('a bc', 'en', { minBreakChars: 2 }), {
    emit: 'a ',
    remainder: 'bc',
  });

  // thaiMaxChars is floored to minBreakChars.
  assert.deepEqual(
    extractStreamingTtsChunk('กขคง', 'th', { minBreakChars: 3, thaiMaxChars: 1 }),
    { emit: 'กขค', remainder: 'ง' }
  );
  // Leading vowel guard requires cut > 1: at cut index 1 it splits the leading vowel.
  assert.deepEqual(
    extractStreamingTtsChunk('เก', 'th', { minBreakChars: 1, thaiMaxChars: 1 }),
    { emit: 'เ', remainder: 'ก' }
  );
  // Leading vowel at final position with cut === length retreats one character.
  assert.deepEqual(
    extractStreamingTtsChunk('กเ', 'th', { minBreakChars: 1, thaiMaxChars: 2 }),
    { emit: 'ก', remainder: 'เ' }
  );
  // Combining mark at cut index is absorbed into emitted chunk.
  assert.deepEqual(
    extractStreamingTtsChunk('กข\u0E34', 'th', { minBreakChars: 1, thaiMaxChars: 2 }),
    { emit: 'กข\u0E34', remainder: '' }
  );
  // Combining mark immediately after a punctuation/whitespace break is also absorbed.
  assert.deepEqual(
    extractStreamingTtsChunk('ab \u0E31cd', 'en', { minBreakChars: 3 }),
    { emit: 'ab \u0E31', remainder: 'cd' }
  );

  // Grapheme-safe prefix holds trailing leading vowels and all-leading-vowel fallback.
  assert.deepEqual(extractStreamingTtsGraphemeSafePrefix('', 'th'), {
    emit: '',
    remainder: '',
  });
  assert.deepEqual(extractStreamingTtsGraphemeSafePrefix('Hello', 'en'), {
    emit: 'Hello',
    remainder: '',
  });
  assert.deepEqual(extractStreamingTtsGraphemeSafePrefix('สวัสดีเ', 'th'), {
    emit: 'สวัสดี',
    remainder: 'เ',
  });
  assert.deepEqual(extractStreamingTtsGraphemeSafePrefix('ไปเแโใไ', 'th'), {
    emit: 'ไป',
    remainder: 'เแโใไ',
  });
  assert.deepEqual(extractStreamingTtsGraphemeSafePrefix('เแโใไ', 'th'), {
    emit: '',
    remainder: 'เแโใไ',
  });
  assert.deepEqual(extractStreamingTtsGraphemeSafePrefix('ก\u0E31เ', 'th'), {
    emit: 'ก\u0E31',
    remainder: 'เ',
  });
  // Thai script detection triggers Thai grapheme mode even without targetLang='th'.
  assert.deepEqual(extractStreamingTtsGraphemeSafePrefix('ไปเ', 'en'), {
    emit: 'ไป',
    remainder: 'เ',
  });
  // targetLang='th' on non-Thai ASCII still emits unchanged.
  assert.deepEqual(extractStreamingTtsGraphemeSafePrefix('Hello', 'th'), {
    emit: 'Hello',
    remainder: '',
  });
});

test('buildSonioxLiveStartConfig tightens Gathering auto endpoint delay to 900ms/1300ms unless explicitly overridden', () => {
  const gatheringNormal = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'et',
    turnMode: 'auto',
    tone: 'couple',
    gatheringMode: true,
  });
  assert.equal(
    gatheringNormal.max_endpoint_delay_ms,
    SONIOX_MAX_ENDPOINT_DELAY_GATHERING_MS
  );
  assert.equal(gatheringNormal.max_endpoint_delay_ms, 900);

  const gatheringRelaxed = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'et',
    turnMode: 'auto',
    tone: 'couple',
    gatheringMode: true,
    pausePacing: 'relaxed',
  });
  assert.equal(
    gatheringRelaxed.max_endpoint_delay_ms,
    SONIOX_MAX_ENDPOINT_DELAY_GATHERING_RELAXED_MS
  );
  assert.equal(gatheringRelaxed.max_endpoint_delay_ms, 1300);

  const gatheringExplicit = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'et',
    turnMode: 'auto',
    tone: 'couple',
    gatheringMode: true,
    maxEndpointDelayMs: 1100,
  });
  assert.equal(gatheringExplicit.max_endpoint_delay_ms, 1100);

  const nonGatheringNormal = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'et',
    turnMode: 'auto',
    tone: 'couple',
  });
  assert.equal(
    nonGatheringNormal.max_endpoint_delay_ms,
    SONIOX_MAX_ENDPOINT_DELAY_MS
  );
  assert.equal(nonGatheringNormal.max_endpoint_delay_ms, 1500);

  const nonGatheringRelaxed = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'et',
    turnMode: 'auto',
    tone: 'couple',
    pausePacing: 'relaxed',
  });
  assert.equal(
    nonGatheringRelaxed.max_endpoint_delay_ms,
    SONIOX_MAX_ENDPOINT_DELAY_RELAXED_MS
  );
  assert.equal(nonGatheringRelaxed.max_endpoint_delay_ms, 2100);

  const gatheringManual = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'et',
    turnMode: 'manual',
    tone: 'couple',
    gatheringMode: true,
  });
  assert.equal(gatheringManual.max_endpoint_delay_ms, undefined);
});

test('buildSonioxLiveStartConfig supports fast pausePacing at 900ms/700ms Gathering while preserving normal/relaxed defaults', () => {
  assert.equal(SONIOX_MAX_ENDPOINT_DELAY_FAST_MS, 900);
  assert.equal(SONIOX_MAX_ENDPOINT_DELAY_GATHERING_FAST_MS, 700);
  assert.equal(SONIOX_MAX_ENDPOINT_DELAY_MS, 1500);
  assert.equal(SONIOX_MAX_ENDPOINT_DELAY_RELAXED_MS, 2100);

  const fastAuto = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    pausePacing: 'fast',
  });
  assert.equal(fastAuto.max_endpoint_delay_ms, SONIOX_MAX_ENDPOINT_DELAY_FAST_MS);
  assert.equal(fastAuto.max_endpoint_delay_ms, 900);

  const fastGathering = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    gatheringMode: true,
    pausePacing: 'fast',
  });
  assert.equal(
    fastGathering.max_endpoint_delay_ms,
    SONIOX_MAX_ENDPOINT_DELAY_GATHERING_FAST_MS
  );
  assert.equal(fastGathering.max_endpoint_delay_ms, 700);

  const fastExplicit = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    pausePacing: 'fast',
    maxEndpointDelayMs: 1200,
  });
  assert.equal(fastExplicit.max_endpoint_delay_ms, 1200);

  const fastGatheringExplicit = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    gatheringMode: true,
    pausePacing: 'fast',
    maxEndpointDelayMs: 1200,
  });
  assert.equal(fastGatheringExplicit.max_endpoint_delay_ms, 1200);

  const fastManual = buildSonioxLiveStartConfig({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'manual',
    tone: 'couple',
    pausePacing: 'fast',
  });
  assert.equal(fastManual.max_endpoint_delay_ms, undefined);
});

test('resolveAutoTurnCoalesceDelayMs uses fast holds (500/500/280) only when pausePacing=fast and leaves normal/relaxed unchanged', () => {
  assert.equal(AUTO_TURN_COALESCE_CONNECTOR_FAST_MS, 500);
  assert.equal(AUTO_TURN_COALESCE_NUMBER_FAST_MS, 500);
  assert.equal(AUTO_TURN_COALESCE_BILINGUAL_GRACE_FAST_MS, 280);
  assert.equal(AUTO_TURN_COALESCE_CONNECTOR_MS, 800);
  assert.equal(AUTO_TURN_COALESCE_NUMBER_MS, 750);
  assert.equal(AUTO_TURN_COALESCE_NUMBER_RELAXED_MS, 850);
  assert.equal(AUTO_TURN_COALESCE_BILINGUAL_GRACE_MS, 450);
  assert.equal(AUTO_TURN_COALESCE_BILINGUAL_GRACE_RELAXED_MS, 650);

  for (const unfinished of ['I want to go because', 'ไปกินข้าวแล้วก็', 'Ma mõtlesin aga']) {
    assert.equal(
      resolveAutoTurnCoalesceDelayMs({
        text: unfinished,
        turnMode: 'auto',
        reason: 'endpoint',
        pausePacing: 'fast',
      }),
      AUTO_TURN_COALESCE_CONNECTOR_FAST_MS,
      `Expected fast connector hold for "${unfinished}"`
    );
    assert.equal(
      resolveAutoTurnCoalesceDelayMs({
        text: unfinished,
        turnMode: 'auto',
        reason: 'endpoint',
        pausePacing: 'normal',
      }),
      AUTO_TURN_COALESCE_CONNECTOR_MS
    );
    assert.equal(
      resolveAutoTurnCoalesceDelayMs({
        text: unfinished,
        turnMode: 'auto',
        reason: 'endpoint',
        pausePacing: 'relaxed',
      }),
      AUTO_TURN_COALESCE_CONNECTOR_MS
    );
  }

  for (const numPhrase of ['It costs 500', 'ราคาห้าร้อย', 'On March']) {
    assert.equal(
      resolveAutoTurnCoalesceDelayMs({
        text: numPhrase,
        turnMode: 'auto',
        reason: 'endpoint',
        pausePacing: 'fast',
      }),
      AUTO_TURN_COALESCE_NUMBER_FAST_MS,
      `Expected fast number hold for "${numPhrase}"`
    );
    assert.equal(
      resolveAutoTurnCoalesceDelayMs({
        text: numPhrase,
        turnMode: 'auto',
        reason: 'endpoint',
      }),
      AUTO_TURN_COALESCE_NUMBER_MS
    );
    assert.equal(
      resolveAutoTurnCoalesceDelayMs({
        text: numPhrase,
        turnMode: 'auto',
        reason: 'endpoint',
        pausePacing: 'relaxed',
      }),
      AUTO_TURN_COALESCE_NUMBER_RELAXED_MS
    );
  }

  for (const fragment of ['Yesterday I went', 'We should go to', 'เมื่อวานเค้าไป', 'Ma pean']) {
    assert.equal(
      resolveAutoTurnCoalesceDelayMs({
        text: fragment,
        turnMode: 'auto',
        reason: 'endpoint',
        pausePacing: 'fast',
      }),
      AUTO_TURN_COALESCE_BILINGUAL_GRACE_FAST_MS,
      `Expected fast bilingual grace hold for "${fragment}"`
    );
    assert.equal(
      resolveAutoTurnCoalesceDelayMs({
        text: fragment,
        turnMode: 'auto',
        reason: 'endpoint',
      }),
      AUTO_TURN_COALESCE_BILINGUAL_GRACE_MS
    );
    assert.equal(
      resolveAutoTurnCoalesceDelayMs({
        text: fragment,
        turnMode: 'auto',
        reason: 'endpoint',
        pausePacing: 'relaxed',
      }),
      AUTO_TURN_COALESCE_BILINGUAL_GRACE_RELAXED_MS
    );
  }

  // Explicit tuning overrides still win under fast pacing.
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'I want to go because',
      turnMode: 'auto',
      reason: 'endpoint',
      pausePacing: 'fast',
      tuning: { connectorMs: 123, numberMs: 234, bilingualGraceMs: 345 },
    }),
    123
  );
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'It costs 500',
      turnMode: 'auto',
      reason: 'endpoint',
      pausePacing: 'fast',
      tuning: { numberMs: 234 },
    }),
    234
  );
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'We should go to',
      turnMode: 'auto',
      reason: 'endpoint',
      pausePacing: 'fast',
      tuning: { bilingualGraceMs: 345 },
    }),
    345
  );
  // Fast pacing does not inherit relaxed extra grace for complete short fragments.
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'coffee please',
      turnMode: 'auto',
      reason: 'endpoint',
      pausePacing: 'fast',
    }),
    0
  );
  assert.equal(
    resolveAutoTurnCoalesceDelayMs({
      text: 'coffee please',
      turnMode: 'auto',
      reason: 'endpoint',
      pausePacing: 'relaxed',
    }),
    AUTO_TURN_COALESCE_BILINGUAL_GRACE_RELAXED_MS
  );
});

test('SonioxLiveTurnAssembler Thai-lane 2-token hysteresis ignores 1-token flicker and splits confirmed speaker changes cleanly', () => {
  const asm = new SonioxLiveTurnAssembler('auto', 'et', {
    splitOnSpeakerChange: true,
    minSpeakerChangeTokens: 2,
  });

  // 1-token diarization flicker (speaker 1 -> 2 -> 1) must NOT split mid-sentence.
  const f1 = asm.pushMessage({
    tokens: [
      { text: 'สวัสดี', is_final: true, language: 'th', speaker: '1', start_ms: 0, end_ms: 400 },
    ],
  });
  assert.equal(f1.completedTurn, null);
  assert.equal(asm.getActiveSpeaker(), '1');

  const f2 = asm.pushMessage({
    tokens: [
      { text: 'ครับ', is_final: true, language: 'th', speaker: '2', start_ms: 400, end_ms: 700 },
    ],
  });
  assert.equal(f2.completedTurn, null);
  assert.equal(asm.getActiveSpeaker(), '1', 'Pending speaker switch must not overwrite active speaker');

  const f3 = asm.pushMessage({
    tokens: [
      { text: 'นะ', is_final: true, language: 'th', speaker: '1', start_ms: 700, end_ms: 900 },
    ],
  });
  assert.equal(f3.completedTurn, null);
  assert.equal(asm.getActiveSpeaker(), '1');

  const flickerEnd = asm.pushMessage({
    tokens: [{ text: '<end>', is_final: true }],
  });
  assert.equal(flickerEnd.completedTurn?.text, 'สวัสดีครับนะ');
  assert.equal(flickerEnd.completedTurn?.reason, 'endpoint');
  assert.equal(flickerEnd.completedTurn?.speaker, '1');

  // Confirmed 2-token speaker change across frames splits cleanly at pending tokenStartIndex/charOffset.
  const a1 = asm.pushMessage({
    tokens: [
      { text: 'สวัสดี', is_final: true, language: 'th', speaker: '1', start_ms: 1000, end_ms: 1400 },
    ],
  });
  assert.equal(a1.completedTurn, null);
  const a2 = asm.pushMessage({
    tokens: [
      { text: 'ครับ', is_final: true, language: 'th', speaker: '2', start_ms: 1400, end_ms: 1700 },
    ],
  });
  assert.equal(a2.completedTurn, null);
  assert.equal(asm.getActiveSpeaker(), '1');
  const a3 = asm.pushMessage({
    tokens: [
      { text: 'ค่ะ', is_final: true, language: 'th', speaker: '2', start_ms: 1700, end_ms: 2000 },
    ],
  });
  assert.equal(a3.completedTurn?.text, 'สวัสดี');
  assert.equal(a3.completedTurn?.reason, 'speaker_change');
  assert.equal(a3.completedTurn?.speaker, '1');
  assert.equal(a3.completedTurn?.tokens?.length, 1);
  assert.equal(a3.completedTurn?.tokens?.[0]?.speaker, '1');
  assert.equal(a3.postCompleteInputDelta, 'ค่ะ');
  assert.equal(a3.postCompleteSpeaker, '2');
  assert.equal(asm.getActiveSpeaker(), '2');
  assert.equal(a3.postCompleteLangHint, 'th');

  const aEnd = asm.pushMessage({
    tokens: [{ text: '<end>', is_final: true }],
  });
  assert.equal(aEnd.completedTurn?.text, 'ครับค่ะ');
  assert.equal(aEnd.completedTurn?.reason, 'endpoint');
  assert.equal(aEnd.completedTurn?.speaker, '2');
  assert.equal(aEnd.completedTurn?.tokens?.length, 2);
  assert.ok(aEnd.completedTurn?.tokens?.every((t) => t.speaker === '2'));

  // Same-frame 3-token confirmed switch cleanly separates inputDelta (Speaker 1) from postCompleteInputDelta (Speaker 2).
  const b = asm.pushMessage({
    tokens: [
      { text: 'สวัสดี', is_final: true, language: 'th', speaker: '1', start_ms: 3000, end_ms: 3300 },
      { text: 'ครับ', is_final: true, language: 'th', speaker: '2', start_ms: 3300, end_ms: 3600 },
      { text: 'ค่ะ', is_final: true, language: 'th', speaker: '2', start_ms: 3600, end_ms: 3900 },
    ],
  });
  assert.equal(b.completedTurn?.text, 'สวัสดี');
  assert.equal(b.completedTurn?.reason, 'speaker_change');
  assert.equal(b.completedTurn?.speaker, '1');
  assert.equal(b.inputDelta, 'สวัสดี');
  assert.equal(b.postCompleteInputDelta, 'ครับค่ะ');
  assert.equal(b.postCompleteSpeaker, '2');
  assert.equal(asm.getActiveSpeaker(), '2');
  const bEnd = asm.pushMessage({
    tokens: [{ text: '<end>', is_final: true }],
  });
  assert.equal(bEnd.completedTurn?.text, 'ครับค่ะ');
  assert.equal(bEnd.completedTurn?.speaker, '2');

  // Acoustic pause gap >= 350ms and long token >= 8 chars split immediately even with minSpeakerChangeTokens=2.
  const gapAsm = new SonioxLiveTurnAssembler('auto', 'et', {
    splitOnSpeakerChange: true,
    minSpeakerChangeTokens: 2,
  });
  gapAsm.pushMessage({
    tokens: [
      { text: 'สวัสดี', is_final: true, language: 'th', speaker: '1', start_ms: 0, end_ms: 500 },
    ],
  });
  const gapSplit = gapAsm.pushMessage({
    tokens: [
      { text: 'ครับ', is_final: true, language: 'th', speaker: '2', start_ms: 900, end_ms: 1200 },
    ],
  });
  assert.equal(gapSplit.completedTurn?.text, 'สวัสดี');
  assert.equal(gapSplit.completedTurn?.reason, 'speaker_change');
  assert.equal(gapSplit.postCompleteInputDelta, 'ครับ');
  assert.equal(gapAsm.getActiveSpeaker(), '2');

  const longAsm = new SonioxLiveTurnAssembler('auto', 'et', {
    splitOnSpeakerChange: true,
    minSpeakerChangeTokens: 2,
  });
  longAsm.pushMessage({
    tokens: [
      { text: 'สวัสดี', is_final: true, language: 'th', speaker: '1', start_ms: 0, end_ms: 500 },
    ],
  });
  const longSplit = longAsm.pushMessage({
    tokens: [
      { text: 'สวัสดีครับ', is_final: true, language: 'th', speaker: '2', start_ms: 500, end_ms: 1000 },
    ],
  });
  assert.equal(longSplit.completedTurn?.text, 'สวัสดี');
  assert.equal(longSplit.completedTurn?.reason, 'speaker_change');
  assert.equal(longSplit.postCompleteInputDelta, 'สวัสดีครับ');
  assert.equal(longAsm.getActiveSpeaker(), '2');
});

test('SonioxLiveTurnAssembler gathering open-turn caps split on pause gap, sentence soft cap, and hard runaway cap', () => {
  // Pause gap >= 900ms with sentence-ending punctuation splits BEFORE appending the new token.
  const gapAsm = new SonioxLiveTurnAssembler('auto', 'en', {
    gatheringOpenTurnCaps: true,
  });
  const firstSentence = 'Hello there my good friend.';
  const g1 = gapAsm.pushMessage({
    tokens: [
      { text: firstSentence, is_final: true, language: 'en', start_ms: 0, end_ms: 1000 },
    ],
  });
  assert.equal(g1.completedTurn, null);
  const g2 = gapAsm.pushMessage({
    tokens: [
      { text: 'Next sentence', is_final: true, language: 'en', start_ms: 1900, end_ms: 2400 },
    ],
  });
  assert.equal(g2.completedTurn?.text, firstSentence);
  assert.equal(g2.completedTurn?.reason, 'endpoint');
  assert.equal(g2.postCompleteInputDelta, 'Next sentence');

  // Gap >= 1300ms splits even without punctuation.
  const gapLong = new SonioxLiveTurnAssembler('auto', 'en', {
    gatheringOpenTurnCaps: true,
  });
  const noPunctFirst = 'This is a long enough first part';
  gapLong.pushMessage({
    tokens: [
      { text: noPunctFirst, is_final: true, language: 'en', start_ms: 0, end_ms: 1000 },
    ],
  });
  const gapLongRes = gapLong.pushMessage({
    tokens: [
      { text: ' and more', is_final: true, language: 'en', start_ms: 2300, end_ms: 2700 },
    ],
  });
  assert.equal(gapLongRes.completedTurn?.text, noPunctFirst);
  assert.equal(gapLongRes.completedTurn?.reason, 'endpoint');

  // 900ms gap without punctuation and < 70 chars must NOT split.
  const noGap = new SonioxLiveTurnAssembler('auto', 'en', {
    gatheringOpenTurnCaps: true,
  });
  noGap.pushMessage({
    tokens: [
      { text: noPunctFirst, is_final: true, language: 'en', start_ms: 0, end_ms: 1000 },
    ],
  });
  const noGapRes = noGap.pushMessage({
    tokens: [
      { text: ' and more', is_final: true, language: 'en', start_ms: 1900, end_ms: 2300 },
    ],
  });
  assert.equal(noGapRes.completedTurn, null);
  const noGapEnd = noGap.pushMessage({
    tokens: [{ text: '<end>', is_final: true }],
  });
  assert.equal(
    noGapEnd.completedTurn?.text,
    'This is a long enough first part and more'
  );

  // Sentence-boundary soft cap at >= 160 chars splits AFTER appending the boundary token.
  const sentenceAsm = new SonioxLiveTurnAssembler('auto', 'en', {
    gatheringOpenTurnCaps: true,
  });
  const s160 = `${'a'.repeat(159)}.`;
  const sentenceRes = sentenceAsm.pushMessage({
    tokens: [
      { text: s160, is_final: true, language: 'en', start_ms: 0, end_ms: 1000 },
    ],
  });
  assert.equal(sentenceRes.completedTurn?.text, s160);
  assert.equal(sentenceRes.completedTurn?.reason, 'endpoint');

  // Thai terminal particle soft cap at >= 10s turn span.
  const thaiAsm = new SonioxLiveTurnAssembler('auto', 'et', {
    gatheringOpenTurnCaps: true,
  });
  const t1 = thaiAsm.pushMessage({
    tokens: [
      { text: 'สวัสดี', is_final: true, language: 'th', start_ms: 0, end_ms: 1000 },
    ],
  });
  assert.equal(t1.completedTurn, null);
  const t2 = thaiAsm.pushMessage({
    tokens: [
      { text: 'ครับ', is_final: true, language: 'th', start_ms: 10_000, end_ms: 10_500 },
    ],
  });
  assert.equal(t2.completedTurn?.text, 'สวัสดีครับ');
  assert.equal(t2.completedTurn?.reason, 'endpoint');

  // Thai clause soft cap with trailing whitespace at >= 160 chars.
  const thaiSpaceAsm = new SonioxLiveTurnAssembler('auto', 'et', {
    gatheringOpenTurnCaps: true,
  });
  const longThai = 'ก'.repeat(160);
  const thaiSpace1 = thaiSpaceAsm.pushMessage({
    tokens: [
      { text: longThai, is_final: true, language: 'th', start_ms: 0, end_ms: 2000 },
    ],
  });
  assert.equal(thaiSpace1.completedTurn, null);
  const thaiSpace2 = thaiSpaceAsm.pushMessage({
    tokens: [
      { text: ' ', is_final: true, language: 'th', start_ms: 2000, end_ms: 2100 },
    ],
  });
  assert.equal(thaiSpace2.completedTurn?.text, longThai);
  assert.equal(thaiSpace2.completedTurn?.reason, 'endpoint');

  // Hard runaway cap at >= 300 chars splits AFTER appending the token.
  const hardAsm = new SonioxLiveTurnAssembler('auto', 'en', {
    gatheringOpenTurnCaps: true,
  });
  const s301 = 'a'.repeat(301);
  const hardRes = hardAsm.pushMessage({
    tokens: [
      { text: s301, is_final: true, language: 'en', start_ms: 0, end_ms: 1000 },
    ],
  });
  assert.equal(hardRes.completedTurn?.text, s301);
  assert.equal(hardRes.completedTurn?.reason, 'endpoint');

  // Hard runaway cap at >= 18s turn span splits AFTER appending the token.
  const spanAsm = new SonioxLiveTurnAssembler('auto', 'en', {
    gatheringOpenTurnCaps: true,
  });
  spanAsm.pushMessage({
    tokens: [
      { text: 'Hello', is_final: true, language: 'en', start_ms: 0, end_ms: 1000 },
    ],
  });
  const spanRes = spanAsm.pushMessage({
    tokens: [
      { text: ' world', is_final: true, language: 'en', start_ms: 18_000, end_ms: 19_000 },
    ],
  });
  assert.equal(spanRes.completedTurn?.text, 'Hello world');
  assert.equal(spanRes.completedTurn?.reason, 'endpoint');

  // Below the hard character threshold does not split.
  const belowHard = new SonioxLiveTurnAssembler('auto', 'en', {
    gatheringOpenTurnCaps: true,
  });
  const s299 = 'a'.repeat(299);
  const belowRes = belowHard.pushMessage({
    tokens: [
      { text: s299, is_final: true, language: 'en', start_ms: 0, end_ms: 1000 },
    ],
  });
  assert.equal(belowRes.completedTurn, null);
});

test('mergeCompletedSonioxTurns picks speaker by weighted merged token chars with longer-text fallback', () => {
  const weighted = mergeCompletedSonioxTurns(
    {
      text: 'Hello there',
      speaker: '1',
      reason: 'endpoint',
      tokens: [{ text: 'Hello there', speaker: '1' }],
    },
    {
      text: ' friend',
      speaker: '2',
      reason: 'endpoint',
      tokens: [
        { text: ' friend', speaker: '1' },
        { text: '!', speaker: '2' },
      ],
    }
  );
  assert.equal(weighted.speaker, '1');

  const fallbackFirst = mergeCompletedSonioxTurns(
    { text: 'Long first utterance', speaker: '1', reason: 'endpoint' },
    { text: 'yes', speaker: '2', reason: 'endpoint' }
  );
  assert.equal(fallbackFirst.speaker, '1');

  const fallbackSecond = mergeCompletedSonioxTurns(
    { text: 'no', speaker: '1', reason: 'endpoint' },
    { text: 'Much longer second utterance', speaker: '2', reason: 'endpoint' }
  );
  assert.equal(fallbackSecond.speaker, '2');
});

test('SonioxLiveTurnAssembler non-gathering open-turn safety cap splits runaway turns while leaving normal turns untouched', () => {
  // Soft sentence-boundary split at >= 420 chars.
  const sentenceAsm = new SonioxLiveTurnAssembler('auto', 'en');
  const sentenceText = `${'a'.repeat(419)}.`;
  const sentenceRes = sentenceAsm.pushMessage({
    tokens: [
      { text: sentenceText, is_final: true, language: 'en', start_ms: 0, end_ms: 1000 },
    ],
  });
  assert.equal(sentenceRes.completedTurn?.text, sentenceText);
  assert.equal(sentenceRes.completedTurn?.reason, 'endpoint');

  // Below the soft threshold does not split.
  const belowSoftAsm = new SonioxLiveTurnAssembler('auto', 'en');
  const belowSoftRes = belowSoftAsm.pushMessage({
    tokens: [
      { text: `${'a'.repeat(350)}.`, is_final: true, language: 'en', start_ms: 0, end_ms: 1000 },
    ],
  });
  assert.equal(belowSoftRes.completedTurn, null);

  // Soft Thai polite-ending split at >= 25s turn span (Thai-dominant only).
  const thaiAsm = new SonioxLiveTurnAssembler('auto', 'et');
  const t1 = thaiAsm.pushMessage({
    tokens: [
      { text: 'สวัสดี', is_final: true, language: 'th', start_ms: 0, end_ms: 1000 },
    ],
  });
  assert.equal(t1.completedTurn, null);
  const t2 = thaiAsm.pushMessage({
    tokens: [
      { text: 'ครับ', is_final: true, language: 'th', start_ms: 25_000, end_ms: 25_500 },
    ],
  });
  assert.equal(t2.completedTurn?.text, 'สวัสดีครับ');
  assert.equal(t2.completedTurn?.reason, 'endpoint');

  // Trailing whitespace alone at 25s must NOT mid-clause split Thai speech.
  const thaiMidAsm = new SonioxLiveTurnAssembler('auto', 'en');
  thaiMidAsm.pushMessage({
    tokens: [
      { text: 'ผม', is_final: true, language: 'th', start_ms: 0, end_ms: 1000 },
    ],
  });
  const thaiMidRes = thaiMidAsm.pushMessage({
    tokens: [
      { text: 'คิดว่า ', is_final: true, language: 'th', start_ms: 25_000, end_ms: 25_500 },
    ],
  });
  assert.equal(thaiMidRes.completedTurn, null);

  // Hard runaway split at >= 650 chars.
  const hardAsm = new SonioxLiveTurnAssembler('auto', 'en');
  const hardText = 'a'.repeat(650);
  const hardRes = hardAsm.pushMessage({
    tokens: [
      { text: hardText, is_final: true, language: 'en', start_ms: 0, end_ms: 1000 },
    ],
  });
  assert.equal(hardRes.completedTurn?.text, hardText);
  assert.equal(hardRes.completedTurn?.reason, 'endpoint');

  // Hard runaway split at >= 35s span with word boundary token.
  const spanAsm = new SonioxLiveTurnAssembler('auto', 'en');
  spanAsm.pushMessage({
    tokens: [
      { text: 'Hello', is_final: true, language: 'en', start_ms: 0, end_ms: 1000 },
    ],
  });
  const spanRes = spanAsm.pushMessage({
    tokens: [
      { text: ' world', is_final: true, language: 'en', start_ms: 35_000, end_ms: 36_000 },
    ],
  });
  assert.equal(spanRes.completedTurn?.text, 'Hello world');
  assert.equal(spanRes.completedTurn?.reason, 'endpoint');

  // Below the hard threshold does not split normal non-gathering turns.
  const belowHardAsm = new SonioxLiveTurnAssembler('auto', 'en');
  const belowHardRes = belowHardAsm.pushMessage({
    tokens: [
      { text: 'b'.repeat(649), is_final: true, language: 'en', start_ms: 0, end_ms: 1000 },
    ],
  });
  assert.equal(belowHardRes.completedTurn, null);
});

test('resolveAgentTextTargetChars exports 700ms lookahead constants and gates English/Estonian/Thai words by start time', () => {
  assert.equal(DEFAULT_AGENT_TEXT_LOOKAHEAD_MS, 700);
  assert.equal(MIN_AGENT_TEXT_LOOKAHEAD_MS, 80);
  assert.equal(MAX_AGENT_TEXT_LOOKAHEAD_MS, 1200);

  const english = 'Hello world again';
  // Word starts: Hello=0, world=6, again=12.
  const englishStarts = Array.from({ length: english.length }, (_, i) =>
    i < 6 ? i * 40 : i < 12 ? 500 + (i - 6) * 60 : 1400 + (i - 12) * 50
  );
  assert.equal(
    resolveAgentTextTargetChars({
      text: english,
      event: { playedMs: 0, durationMs: 3000, audioEnded: false },
      playedChars: 0,
      targetLang: 'en',
      characterStartTimesMs: englishStarts,
    }),
    'Hello world'.length
  );
  // Horizon exactly at the next word's start time still includes that whole word.
  assert.equal(
    resolveAgentTextTargetChars({
      text: english,
      event: { playedMs: 0, durationMs: 3000, audioEnded: false },
      playedChars: 0,
      lookaheadMs: 1400,
      targetLang: 'en',
      characterStartTimesMs: englishStarts,
    }),
    english.length
  );

  const estonian = 'Tere hommikust kuidas';
  const etStarts = Array.from({ length: estonian.length }, (_, i) =>
    i < 5 ? i * 50 : i < 15 ? 450 + (i - 5) * 40 : 1300 + (i - 15) * 50
  );
  assert.equal(
    resolveAgentTextTargetChars({
      text: estonian,
      event: { playedMs: 0, durationMs: 2600, audioEnded: false },
      playedChars: 0,
      targetLang: 'et',
      characterStartTimesMs: etStarts,
    }),
    'Tere hommikust'.length
  );

  // Thai aligned timestamps: include words whose start <= horizon, never split clusters.
  const thai = 'สวัสดีครับวันนี้';
  const thaiStarts = Array.from({ length: thai.length }, (_, i) =>
    i < 6 ? i * 40 : i < 10 ? 500 + (i - 6) * 30 : 1500 + (i - 10) * 50
  );
  const thaiTarget = resolveAgentTextTargetChars({
    text: thai,
    event: { playedMs: 0, durationMs: 3000, audioEnded: false },
    playedChars: 0,
    targetLang: 'th',
    characterStartTimesMs: thaiStarts,
  });
  assert.ok(thaiTarget >= 10, `expected Thai words through index 10, got ${thaiTarget}`);
  assert.ok(thaiTarget < thai.length, 'third Thai word starts past 700ms horizon');
});

test('resolveAgentTextTargetChars falls back to proportional word timing and grapheme-safe boundaries', () => {
  const text = 'one two three four five six seven eight nine ten';
  const expectedThroughThree = text.indexOf(' four');
  assert.equal(
    resolveAgentTextTargetChars({
      text,
      event: { playedMs: 0, durationMs: 4000, audioEnded: false },
      playedChars: 0,
      targetLang: 'en',
    }),
    expectedThroughThree
  );
  // Shorter lookahead advances only through the first word's start window.
  assert.equal(
    resolveAgentTextTargetChars({
      text,
      event: { playedMs: 0, durationMs: 4000, audioEnded: false },
      playedChars: 0,
      lookaheadMs: 80,
      targetLang: 'en',
    }),
    'one'.length
  );
  // Missing playedMs estimates from playedChars/text.length * duration.
  const twoWords = 'abcdefghij klmnopqrst';
  assert.equal(
    resolveAgentTextTargetChars({
      text: twoWords,
      event: { durationMs: 2100, audioEnded: false },
      playedChars: 10,
      targetLang: 'en',
    }),
    twoWords.length
  );
  assert.equal(
    resolveAgentTextTargetChars({
      text: twoWords,
      event: { durationMs: 2100, audioEnded: false },
      playedChars: 0,
      targetLang: 'en',
    }),
    'abcdefghij'.length
  );
  // Truncated/barge-in audioEnded never sends unplayed future words.
  assert.equal(
    resolveAgentTextTargetChars({
      text,
      event: { playedMs: 200, durationMs: 4000, audioEnded: true },
      playedChars: 5,
      targetLang: 'en',
    }),
    5
  );
  assert.equal(
    resolveAgentTextTargetChars({
      text,
      event: { playedMs: 3990, durationMs: 4000, audioEnded: true },
      playedChars: 20,
      targetLang: 'en',
    }),
    text.length
  );
  assert.equal(
    resolveAgentTextTargetChars({
      text,
      event: { audioEnded: true },
      playedChars: 0,
      targetLang: 'en',
    }),
    text.length
  );
  // Grapheme-safe truncation: never split a Thai combining cluster or emoji pair.
  assert.equal(
    resolveAgentTextTargetChars({
      text: 'กัข',
      event: { playedMs: 10, durationMs: 1000, audioEnded: true },
      playedChars: 1,
      targetLang: 'th',
    }),
    0
  );
  assert.equal(
    resolveAgentTextTargetChars({
      text: 'ab😀cd',
      event: { playedMs: 10, durationMs: 1000, audioEnded: true },
      playedChars: 3,
      targetLang: 'en',
    }),
    2
  );
  // Partial aligned timestamps (e.g. first clause synthesized in Simultaneous Speech)
  // must NOT fall back to proportional timing and leak un-synthesized future words early.
  const twoClauseText = 'hello world later clause';
  const partialStarts = new Array<number>(11).fill(0); // covers only "hello world"
  partialStarts[6] = 300;
  assert.equal(
    resolveAgentTextTargetChars({
      text: twoClauseText,
      event: { playedMs: 0, durationMs: 1000, audioEnded: false },
      playedChars: 0,
      lookaheadMs: 700,
      targetLang: 'en',
      characterStartTimesMs: partialStarts,
    }),
    11
  );
});
