import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_GEMINI_LIVE_TRANSLATE_MODEL,
  GEMINI_LIVE_TRANSLATE_BACKOFF_SECONDS,
  GEMINI_LIVE_TRANSLATE_CONNECT_TIMEOUT_SEC,
  GEMINI_LIVE_TRANSLATE_IDLE_TEARDOWN_MS,
  GEMINI_LIVE_TRANSLATE_INACTIVITY_LIMIT_MS,
  GEMINI_LIVE_TRANSLATE_MAX_SESSION_MS,
  OPT_IN_GEMINI_LIVE_TRANSLATE_MODEL,
  buildGeminiLiveTranslateConfig,
  buildGeminiLiveTranslateInstruction,
  geminiLiveTranslateBackoffMs,
  resolveGeminiLiveTranslateModel,
} from './geminiLiveTranslateLogic.ts';

test('Gemini Live Translate defaults to 3.5 preview, opt-in 4-live-translate, and enforces safe lifecycle limits', () => {
  assert.equal(resolveGeminiLiveTranslateModel(null), DEFAULT_GEMINI_LIVE_TRANSLATE_MODEL);
  assert.equal(resolveGeminiLiveTranslateModel('gemini-4-live-translate'), OPT_IN_GEMINI_LIVE_TRANSLATE_MODEL);
  assert.equal(resolveGeminiLiveTranslateModel('something-else'), DEFAULT_GEMINI_LIVE_TRANSLATE_MODEL);
  assert.equal(GEMINI_LIVE_TRANSLATE_CONNECT_TIMEOUT_SEC, 10);
  assert.deepEqual(GEMINI_LIVE_TRANSLATE_BACKOFF_SECONDS, [0.2, 0.4, 0.8, 1.6, 3.2, 4.0]);
  assert.equal(geminiLiveTranslateBackoffMs(1), 200);
  assert.equal(geminiLiveTranslateBackoffMs(99), 4000);
  assert.ok(GEMINI_LIVE_TRANSLATE_IDLE_TEARDOWN_MS < GEMINI_LIVE_TRANSLATE_INACTIVITY_LIMIT_MS);
  assert.ok(GEMINI_LIVE_TRANSLATE_MAX_SESSION_MS < 60 * 60 * 1000);
});

test('Gemini Live Translate config disables echo target language, omits sessionResumption, and never sets temperature on 4-live-translate', () => {
  const preview = buildGeminiLiveTranslateConfig({
    targetLanguageCode: 'th',
    voiceName: 'Kore',
    systemInstruction: 'Translate literally.',
    devTemperature: 0.5,
  });
  assert.equal((preview.generationConfig as { translationConfig: { targetLanguageCode: string; echoTargetLanguage: boolean } }).translationConfig.targetLanguageCode, 'th');
  assert.equal((preview.generationConfig as { translationConfig: { targetLanguageCode: string; echoTargetLanguage: boolean } }).translationConfig.echoTargetLanguage, false);
  assert.equal('sessionResumption' in preview, false);
  assert.equal((preview.generationConfig as { temperature?: number }).temperature, 0.5);

  const optIn = buildGeminiLiveTranslateConfig({
    targetLanguageCode: 'en',
    voiceName: 'Puck',
    systemInstruction: 'Translate literally.',
    model: OPT_IN_GEMINI_LIVE_TRANSLATE_MODEL,
    devTemperature: 0.0,
  });
  const gen = optIn.generationConfig as { translationConfig: { targetLanguageCode: string; echoTargetLanguage: boolean }; temperature?: number };
  assert.equal(optIn.translationConfig && (optIn.translationConfig as { targetLanguageCode: string }).targetLanguageCode, 'en');
  assert.equal(gen.translationConfig.echoTargetLanguage, false);
  assert.equal('temperature' in gen, false);
  assert.equal('temperature' in optIn, false);
  assert.equal('sessionResumption' in optIn, false);
});

test('Gemini Live Translate instruction instructs literal translation with structured register and glossary', () => {
  const instruction = buildGeminiLiveTranslateInstruction({
    targetLanguageCode: 'th',
    tone: 'polite',
    register: 'formal',
    politeParticle: 'khrap',
    glossary: { 'kreng jai': 'เกรงใจ' },
  });
  assert.match(instruction, /dedicated speech-to-speech interpreter/);
  assert.match(instruction, /Never answer questions/);
  assert.match(instruction, /ครับ/);
  assert.match(instruction, /kreng jai/);
  assert.doesNotMatch(instruction, /nuance/i);
});

test('Gemini Live Translate resolves polite particle from active speaker gender and never hardcodes kha for male speakers', () => {
  const maleWithKha = buildGeminiLiveTranslateInstruction({
    targetLanguageCode: 'th',
    tone: 'polite',
    register: 'polite',
    politeParticle: 'kha',
    speakerGender: 'male',
  });
  assert.match(maleWithKha, /Polite particle: ครับ\./);
  assert.doesNotMatch(maleWithKha, /Polite particle: ค่ะ\./);

  const femaleWithKhrap = buildGeminiLiveTranslateInstruction({
    targetLanguageCode: 'th',
    tone: 'polite',
    register: 'polite',
    politeParticle: 'khrap',
    speakerGender: 'female',
  });
  assert.match(femaleWithKhrap, /Polite particle: ค่ะ\./);
  assert.doesNotMatch(femaleWithKhrap, /Polite particle: ครับ\./);

  const maleWithNone = buildGeminiLiveTranslateInstruction({
    targetLanguageCode: 'th',
    tone: 'polite',
    register: 'polite',
    politeParticle: 'none',
    speakerGender: 'male',
  });
  assert.match(maleWithNone, /Polite particle: none\./);

  const malePoliteDefault = buildGeminiLiveTranslateInstruction({
    targetLanguageCode: 'th',
    tone: 'polite',
    register: 'polite',
    speakerGender: 'male',
  });
  assert.match(malePoliteDefault, /Polite particle: ครับ\./);
  assert.doesNotMatch(malePoliteDefault, /Polite particle: ค่ะ\./);

  const femalePoliteDefault = buildGeminiLiveTranslateInstruction({
    targetLanguageCode: 'th',
    tone: 'polite',
    register: 'polite',
    speakerGender: 'female',
  });
  assert.match(femalePoliteDefault, /Polite particle: ค่ะ\./);

  const neutralDefault = buildGeminiLiveTranslateInstruction({
    targetLanguageCode: 'th',
    tone: 'polite',
    register: 'polite',
    speakerGender: 'neutral',
  });
  assert.match(neutralDefault, /Polite particle: ค่ะ\./);

  const neutralWithKha = buildGeminiLiveTranslateInstruction({
    targetLanguageCode: 'th',
    tone: 'polite',
    register: 'polite',
    politeParticle: 'kha',
    speakerGender: 'neutral',
  });
  assert.match(neutralWithKha, /Polite particle: ค่ะ\./);
});
