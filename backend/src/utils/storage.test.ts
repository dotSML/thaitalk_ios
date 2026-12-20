import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_SETTINGS,
  loadConversationTurns,
  loadSpeakerMemory,
  loadUserSettings,
  parseLiveModel,
  parseLiveTts,
  parsePausePacing,
  parseScenePreset,
  sanitizeSessionGlossary,
  saveConversationTurns,
  saveSpeakerMemory,
  saveUserSettings,
} from './storage.ts';
import type { ConversationTurn, UserSettings } from '../types/translator.ts';

function withMockLocalStorage(run: (store: Map<string, string>) => void): void {
  const store = new Map<string, string>();
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window: unknown }).window = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, String(v));
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
  };
  try {
    run(store);
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window: unknown }).window = prevWindow;
    }
  }
}

test('loadUserSettings validates schema strictly, clamps names, migrates legacy "Her", and ignores corrupt storage', () => {
  withMockLocalStorage((store) => {
    assert.deepEqual(loadUserSettings(), DEFAULT_SETTINGS);

    // Corrupt JSON
    store.set('khuu_user_settings_v1', '{not valid json');
    assert.deepEqual(loadUserSettings(), DEFAULT_SETTINGS);

    // Array instead of object
    store.set('khuu_user_settings_v1', '["bad"]');
    assert.deepEqual(loadUserSettings(), DEFAULT_SETTINGS);

    // Malformed field types + legacy 'Her' + extra legacy voiceMode field
    store.set(
      'khuu_user_settings_v1',
      JSON.stringify({
        partnerLanguage: 'fr',
        enSpeakerName: '   ' + 'A'.repeat(40),
        thSpeakerName: 'Her',
        enSpeakerGender: 'alien',
        thSpeakerGender: 'female',
        defaultTone: 'bossy',
        autoPlayAudio: 'yes',
        showPhonetics: false,
        voiceMode: 'turn-by-turn',
        darkMode: true,
        simultaneousSpeech: 'yes',
      })
    );
    const loaded = loadUserSettings();
    assert.equal(loaded.partnerLanguage, 'en');
    assert.equal(loaded.enSpeakerName, 'A'.repeat(24));
    assert.equal(loaded.thSpeakerName, 'Partner');
    assert.equal(loaded.enSpeakerGender, 'male');
    assert.equal(loaded.thSpeakerGender, 'female');
    assert.equal(loaded.defaultTone, 'couple');
    assert.equal(loaded.autoPlayAudio, true);
    assert.equal(loaded.showPhonetics, false);
    assert.equal(loaded.darkMode, true);
    assert.equal(loaded.simultaneousSpeech, false);
    assert.equal(loaded.liveModel, 'soniox_gemini_polish');
    assert.equal(loaded.liveTts, 'soniox-tts-rt-v2');
    assert.equal('voiceMode' in loaded, false);
    assert.equal('liveMode' in loaded, false);
    assert.equal('proLiveModel' in loaded, false);
    assert.equal('proLiveTts' in loaded, false);

    // Round-trip valid unified settings across all 10 models and both TTS engines
    saveUserSettings({
      ...DEFAULT_SETTINGS,
      partnerLanguage: 'et',
      darkMode: true,
      liveModel: 'soniox-direct',
      liveTts: 'soniox-tts-rt-v2',
      simultaneousSpeech: true,
    });
    assert.equal(loadUserSettings().partnerLanguage, 'et');
    assert.equal(loadUserSettings().darkMode, true);
    assert.equal(loadUserSettings().liveModel, 'soniox-direct');
    assert.equal(loadUserSettings().liveTts, 'soniox-tts-rt-v2');
    assert.equal(loadUserSettings().simultaneousSpeech, true);

    // Default for simultaneousSpeech is false and invalid persisted values fall back cleanly
    assert.equal(DEFAULT_SETTINGS.simultaneousSpeech, false);
    store.set(
      'khuu_user_settings_v1',
      JSON.stringify({ ...DEFAULT_SETTINGS, simultaneousSpeech: 1 })
    );
    assert.equal(loadUserSettings().simultaneousSpeech, false);

    for (const modelId of [
      'soniox_sts_v6',
      'soniox_gemini_polish',
      'gemini_live_translate',
      'apple_offline',
      'soniox-direct',
      'gemini-live-1',
      'gemini-live-duplex-1',
      'gemini-4-helium',
      'gemini-4-neon',
      'claude-haiku-5-5',
      'gpt-6-luna-fast',
    ] as const) {
      saveUserSettings({
        ...DEFAULT_SETTINGS,
        liveModel: modelId,
      });
      assert.equal(loadUserSettings().liveModel, modelId);
    }

    // Invalid, retired, and excluded liveModel values fall back to the default engine
    for (const badModel of [
      'gemini-4-argon',
      'gemini-4-carbon',
      'invalid-model',
      '',
      null,
      42,
    ]) {
      store.set(
        'khuu_user_settings_v1',
        JSON.stringify({ ...DEFAULT_SETTINGS, liveModel: badModel })
      );
      assert.equal(loadUserSettings().liveModel, 'soniox_gemini_polish');
    }

    assert.equal(parseLiveModel('soniox_sts_v6'), 'soniox_sts_v6');
    assert.equal(parseLiveModel('soniox_gemini_polish'), 'soniox_gemini_polish');
    assert.equal(parseLiveModel('gemini_live_translate'), 'gemini_live_translate');
    assert.equal(parseLiveModel('apple_offline'), 'apple_offline');
    assert.equal(parseLiveModel('soniox-direct'), 'soniox-direct');
    assert.equal(parseLiveModel('gemini-live-1'), 'gemini-live-1');
    assert.equal(parseLiveModel('gemini-live-duplex-1'), 'gemini-live-duplex-1');
    assert.equal(parseLiveModel('gemini-4-live'), 'gemini-live-1');
    assert.equal(parseLiveModel('gemini-4-helium'), 'gemini-4-helium');
    assert.equal(parseLiveModel('gemini-4-neon'), 'gemini-4-neon');
    assert.equal(parseLiveModel('claude-haiku-5-5'), 'claude-haiku-5-5');
    assert.equal(parseLiveModel('gpt-6-luna-fast'), 'gpt-6-luna-fast');
    assert.equal(parseLiveModel('  GEMINI-4-NEON '), 'gemini-4-neon');
    assert.equal(parseLiveModel('fast'), 'soniox_sts_v6');
    assert.equal(parseLiveModel('regular'), 'gemini_live_translate');
    assert.equal(parseLiveModel('gemini-4-argon'), 'soniox_gemini_polish');
    assert.equal(parseLiveModel('gemini-4-carbon'), 'soniox_gemini_polish');
    assert.equal(parseLiveModel(null), 'soniox_gemini_polish');

    // Round-trip both valid Live TTS engines
    for (const ttsBackend of ['gemini-3.8-tts', 'soniox-tts-rt-v2'] as const) {
      saveUserSettings({
        ...DEFAULT_SETTINGS,
        liveModel: 'gemini-4-helium',
        liveTts: ttsBackend,
      });
      assert.equal(loadUserSettings().liveTts, ttsBackend);
    }

    // Alias normalization when hydrating persisted liveTts values
    const aliasCases: Array<[string, 'gemini-3.8-tts' | 'soniox-tts-rt-v2']> = [
      ['gemini', 'gemini-3.8-tts'],
      ['  GEMINI-3.8  ', 'gemini-3.8-tts'],
      ['Gemini3.8', 'gemini-3.8-tts'],
      ['soniox', 'soniox-tts-rt-v2'],
      ['  Soniox-TTS  ', 'soniox-tts-rt-v2'],
    ];
    for (const [rawTts, expected] of aliasCases) {
      store.set(
        'khuu_user_settings_v1',
        JSON.stringify({ ...DEFAULT_SETTINGS, liveTts: rawTts })
      );
      assert.equal(loadUserSettings().liveTts, expected);
      assert.equal(parseLiveTts(rawTts), expected);
    }

    // Invalid liveTts values fall back to 'soniox-tts-rt-v2'
    for (const badTts of ['soniox-tts-rt-v1', 'unknown-tts', '', null, 42, {}]) {
      store.set(
        'khuu_user_settings_v1',
        JSON.stringify({ ...DEFAULT_SETTINGS, liveTts: badTts })
      );
      assert.equal(loadUserSettings().liveTts, 'soniox-tts-rt-v2');
    }

    assert.equal(parseLiveTts('gemini-3.8-tts'), 'gemini-3.8-tts');
    assert.equal(parseLiveTts('soniox-tts-rt-v2'), 'soniox-tts-rt-v2');
    assert.equal(parseLiveTts('invalid-tts'), 'soniox-tts-rt-v2');
    assert.equal(parseLiveTts(null), 'soniox-tts-rt-v2');

    // saveUserSettings writes normalized liveModel/liveTts and explicitly omits deprecated keys
    saveUserSettings({
      ...DEFAULT_SETTINGS,
      liveModel: '  HAIKU  ' as UserSettings['liveModel'],
      liveTts: 'soniox' as UserSettings['liveTts'],
      liveMode: 'fast',
      proLiveModel: 'gemini-4-neon',
      proLiveTts: 'gemini-3.8-tts',
    } as UserSettings);
    const persistedRaw = JSON.parse(
      store.get('khuu_user_settings_v1') ?? '{}'
    ) as Record<string, unknown>;
    assert.equal(persistedRaw.liveModel, 'claude-haiku-5-5');
    assert.equal(persistedRaw.liveTts, 'soniox-tts-rt-v2');
    assert.equal('liveMode' in persistedRaw, false);
    assert.equal('proLiveModel' in persistedRaw, false);
    assert.equal('proLiveTts' in persistedRaw, false);

    // Scene preset, pause pacing, and session glossary defaults & sanitization
    assert.equal(DEFAULT_SETTINGS.scenePreset, 'everyday');
    assert.equal(DEFAULT_SETTINGS.sessionGlossary, '');
    assert.equal(DEFAULT_SETTINGS.pausePacing, 'normal');

    saveUserSettings({
      ...DEFAULT_SETTINGS,
      scenePreset: 'medical',
      sessionGlossary: '  Amoxicillin,\t500mg\nParacetamol  ',
      pausePacing: 'relaxed',
    });
    const hydrated = loadUserSettings();
    assert.equal(hydrated.scenePreset, 'medical');
    assert.equal(hydrated.sessionGlossary, 'Amoxicillin, 500mg\nParacetamol');
    assert.equal(hydrated.pausePacing, 'relaxed');

    // Invalid persisted values fall back cleanly and clamp glossary at 400 chars
    store.set(
      'khuu_user_settings_v1',
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        scenePreset: 'spaceship',
        pausePacing: 'turbo',
        sessionGlossary: 'X'.repeat(500),
      })
    );
    const fallback = loadUserSettings();
    assert.equal(fallback.scenePreset, 'everyday');
    assert.equal(fallback.pausePacing, 'normal');
    assert.equal(fallback.sessionGlossary?.length, 400);

    assert.equal(parseScenePreset('dining'), 'dining');
    assert.equal(parseScenePreset('travel'), 'travel');
    assert.equal(parseScenePreset('work'), 'work');
    assert.equal(parseScenePreset('invalid'), 'everyday');
    assert.equal(parsePausePacing('relaxed'), 'relaxed');
    assert.equal(parsePausePacing('invalid'), 'normal');
    assert.equal(sanitizeSessionGlossary('foo\u0000bar'), 'foo bar');

    // Gathering Mode settings defaults, round-trip persistence, and invalid-type fallback
    assert.equal(DEFAULT_SETTINGS.gatheringMode, false);
    assert.equal(DEFAULT_SETTINGS.gatheringAutoClone, true);
    saveUserSettings({
      ...DEFAULT_SETTINGS,
      gatheringMode: true,
      gatheringAutoClone: false,
    });
    const gatheringLoaded = loadUserSettings();
    assert.equal(gatheringLoaded.gatheringMode, true);
    assert.equal(gatheringLoaded.gatheringAutoClone, false);

    store.set(
      'khuu_user_settings_v1',
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        gatheringMode: 'yes',
        gatheringAutoClone: 0,
      })
    );
    const gatheringFallback = loadUserSettings();
    assert.equal(gatheringFallback.gatheringMode, false);
    assert.equal(gatheringFallback.gatheringAutoClone, true);
  });
});

test('loadUserSettings losslessly migrates legacy liveMode / proLiveModel / proLiveTts storage', () => {
  withMockLocalStorage((store) => {
    // 1. Legacy fast mode without proLiveTts -> soniox-direct + soniox-tts-rt-v2
    store.set(
      'khuu_user_settings_v1',
      JSON.stringify({ liveMode: 'fast' })
    );
    let loaded = loadUserSettings();
    assert.equal(loaded.liveModel, 'soniox-direct');
    assert.equal(loaded.liveTts, 'soniox-tts-rt-v2');

    // 2. Legacy fast mode with explicit proLiveTts -> preserves parsed proLiveTts
    store.set(
      'khuu_user_settings_v1',
      JSON.stringify({ liveMode: 'fast', proLiveTts: 'gemini-3.8-tts' })
    );
    loaded = loadUserSettings();
    assert.equal(loaded.liveModel, 'soniox-direct');
    assert.equal(loaded.liveTts, 'gemini-3.8-tts');

    // 3. Legacy regular mode -> gemini-4-live + parsed proLiveTts
    store.set(
      'khuu_user_settings_v1',
      JSON.stringify({ liveMode: 'regular', proLiveTts: 'soniox-tts-rt-v2' })
    );
    loaded = loadUserSettings();
    assert.equal(loaded.liveModel, 'gemini-4-live');
    assert.equal(loaded.liveTts, 'soniox-tts-rt-v2');

    store.set(
      'khuu_user_settings_v1',
      JSON.stringify({ liveMode: 'regular' })
    );
    loaded = loadUserSettings();
    assert.equal(loaded.liveModel, 'gemini-4-live');
    assert.equal(loaded.liveTts, 'soniox-tts-rt-v2');

    // 4. Legacy pro mode -> parsed proLiveModel & proLiveTts
    store.set(
      'khuu_user_settings_v1',
      JSON.stringify({
        liveMode: 'pro',
        proLiveModel: 'claude-haiku-5-5',
        proLiveTts: 'soniox-tts-rt-v2',
      })
    );
    loaded = loadUserSettings();
    assert.equal(loaded.liveModel, 'claude-haiku-5-5');
    assert.equal(loaded.liveTts, 'soniox-tts-rt-v2');

    // Legacy pro mode with missing/invalid proLiveModel defaults to the new default engine
    store.set(
      'khuu_user_settings_v1',
      JSON.stringify({ liveMode: 'pro', proLiveModel: 'gemini-4-argon' })
    );
    loaded = loadUserSettings();
    assert.equal(loaded.liveModel, 'soniox_gemini_polish');
    assert.equal(loaded.liveTts, 'soniox-tts-rt-v2');

    // 5. Missing/invalid liveMode with gatheringMode: true preserves valid LLM proLiveModel
    store.set(
      'khuu_user_settings_v1',
      JSON.stringify({
        liveMode: 'turbo',
        gatheringMode: true,
        proLiveModel: '  GEMINI-4-NEON ',
        proLiveTts: 'soniox',
      })
    );
    loaded = loadUserSettings();
    assert.equal(loaded.liveModel, 'gemini-4-neon');
    assert.equal(loaded.liveTts, 'soniox-tts-rt-v2');

    // Missing liveMode with gatheringMode: true and non-LLM proLiveModel falls back to default LLM
    store.set(
      'khuu_user_settings_v1',
      JSON.stringify({
        gatheringMode: true,
        proLiveModel: 'soniox-direct',
      })
    );
    loaded = loadUserSettings();
    assert.equal(loaded.liveModel, 'soniox_gemini_polish');
    assert.equal(loaded.liveTts, 'soniox-tts-rt-v2');

    // 6. Missing/invalid liveMode without gatheringMode defaults to new-install default
    store.set(
      'khuu_user_settings_v1',
      JSON.stringify({
        liveMode: 'turbo',
        proLiveModel: 'gemini-4-neon',
        proLiveTts: 'soniox-tts-rt-v2',
      })
    );
    loaded = loadUserSettings();
    assert.equal(loaded.liveModel, 'soniox_gemini_polish');
    assert.equal(loaded.liveTts, 'soniox-tts-rt-v2');

    // 7. Already-migrated payload ignores stale liveMode/proLiveModel
    store.set(
      'khuu_user_settings_v1',
      JSON.stringify({
        liveModel: 'soniox-direct',
        liveTts: 'gemini-3.8-tts',
        liveMode: 'pro',
        proLiveModel: 'gemini-4-neon',
        proLiveTts: 'soniox-tts-rt-v2',
      })
    );
    loaded = loadUserSettings();
    assert.equal(loaded.liveModel, 'soniox-direct');
    assert.equal(loaded.liveTts, 'gemini-3.8-tts');
  });
});

test('saveConversationTurns and loadConversationTurns preserve Gathering Mode speaker fields and drop malformed metadata', () => {
  withMockLocalStorage((store) => {
    saveConversationTurns([
      {
        id: 't-gath',
        speaker: 'et',
        sourceLang: 'et',
        targetLang: 'th',
        originalText: 'Tere kõigile!',
        translatedText: 'สวัสดีทุกคนครับ',
        phonetic: '',
        alternatives: [],
        tone: 'casual',
        timestamp: 5000,
        speakerId: '2',
        speakerLabel: 'Marko',
        speakerColorIndex: 1,
        speakerVoiceStatus: 'cloned',
        isGatheringTurn: true,
      },
    ]);
    const loaded = loadConversationTurns();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]?.speakerId, '2');
    assert.equal(loaded[0]?.speakerLabel, 'Marko');
    assert.equal(loaded[0]?.speakerColorIndex, 1);
    assert.equal(loaded[0]?.speakerVoiceStatus, 'cloned');
    assert.equal(loaded[0]?.isGatheringTurn, true);

    // Malformed / control-char metadata is sanitized safely
    store.set(
      'khuu_conversation_turns_v1',
      JSON.stringify([
        {
          id: 't-bad',
          speaker: 'en',
          sourceLang: 'en',
          targetLang: 'th',
          originalText: 'Hi',
          translatedText: 'สวัสดี',
          phonetic: '',
          alternatives: [],
          tone: 'casual',
          timestamp: 6000,
          speakerId: '1\u0007',
          speakerLabel: 'Ana\u0000\nMaria',
          speakerColorIndex: -3,
          speakerVoiceStatus: 'bogus',
          isGatheringTurn: 'yes',
        },
      ])
    );
    const sanitized = loadConversationTurns();
    assert.equal(sanitized[0]?.speakerId, '1');
    assert.equal(sanitized[0]?.speakerLabel, 'Ana Maria');
    assert.equal(sanitized[0]?.speakerColorIndex, undefined);
    assert.equal(sanitized[0]?.speakerVoiceStatus, undefined);
    assert.equal(sanitized[0]?.isGatheringTurn, undefined);
  });
});

test('saveConversationTurns and loadConversationTurns preserve uncertainSpans and avgConfidence', () => {
  withMockLocalStorage(() => {
    saveConversationTurns([
      {
        id: 't-conf',
        speaker: 'en',
        sourceLang: 'en',
        targetLang: 'th',
        originalText: 'It costs 500 baht',
        translatedText: 'ราคา 500 บาท',
        phonetic: '',
        alternatives: [],
        tone: 'couple',
        timestamp: 1234,
        avgConfidence: 0.74,
        uncertainSpans: [
          { start: 9, end: 12, text: '500', confidence: 0.62, isEntityOrNumber: true },
        ],
      },
    ]);
    const loaded = loadConversationTurns();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]?.avgConfidence, 0.74);
    assert.deepEqual(loaded[0]?.uncertainSpans, [
      { start: 9, end: 12, text: '500', confidence: 0.62, isEntityOrNumber: true },
    ]);
  });
});

test('saveConversationTurns strips audioDataUrl and caps stored turns at 50', () => {
  withMockLocalStorage(() => {
    const turns: ConversationTurn[] = Array.from({ length: 65 }, (_, i) => ({
      id: `turn-${i}`,
      speaker: 'en',
      sourceLang: 'en',
      targetLang: 'th',
      originalText: `Line ${i}`,
      translatedText: `ข้อความ ${i}`,
      phonetic: '',
      alternatives: [],
      tone: 'couple',
      timestamp: 1000 + i,
      audioDataUrl: 'data:audio/wav;base64,AAAA',
    }));

    saveConversationTurns(turns);
    const loaded = loadConversationTurns();
    assert.equal(loaded.length, 50);
    assert.equal(loaded[0]?.id, 'turn-15');
    assert.equal(loaded[49]?.id, 'turn-64');
    assert.equal(loaded[49]?.audioDataUrl, undefined);
  });
});

test('loadSpeakerMemory and saveSpeakerMemory sanitize persisted data safely', () => {
  withMockLocalStorage(() => {
    saveSpeakerMemory({
      vocabulary: ['Somchai', 'Somchai', 'ok', 'Chiang Mai'],
      corrections: [
        { id: 'c1', heard: 'Laura', meant: 'Laur', lang: 'en' },
      ],
    });
    const mem = loadSpeakerMemory();
    assert.deepEqual(mem.vocabulary, ['Somchai', 'Chiang Mai']);
    assert.equal(mem.corrections.length, 1);
  });
});
