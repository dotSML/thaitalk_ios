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
  resolveGeminiLiveTranslateVoiceName,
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
  assert.doesNotMatch(neutralDefault, /Polite particle: ค่ะ\./);
  assert.doesNotMatch(neutralDefault, /Polite particle: ครับ\./);
  assert.match(neutralDefault, /neutral consistent polite endings/);

  const neutralWithKha = buildGeminiLiveTranslateInstruction({
    targetLanguageCode: 'th',
    tone: 'polite',
    register: 'polite',
    politeParticle: 'kha',
    speakerGender: 'neutral',
  });
  assert.match(neutralWithKha, /Polite particle: ค่ะ\./);
});

test('Gemini Live Translate treats an untouched default casual/none profile as neutral so polite tone still applies', () => {
  const untouched = buildGeminiLiveTranslateInstruction({
    targetLanguageCode: 'th',
    tone: 'polite',
    register: 'casual',
    politeParticle: 'none',
    speakerGender: 'male',
  });
  assert.match(untouched, /Register: polite/);
  assert.match(untouched, /Polite particle: ครับ\./);
  assert.doesNotMatch(untouched, /Polite particle: none\./);
});

test('Gemini Live Translate adds Estonian source lock, ET accuracy guidance, relationship policy, scene, session glossary, and speaker memory', () => {
  const instruction = buildGeminiLiveTranslateInstruction({
    targetLanguageCode: 'th',
    sourceLang: 'et',
    tone: 'polite',
    relationshipPreset: 'elder',
    speakerGender: 'female',
    scenePreset: 'dining',
    sessionGlossary: 'Bolt, Kadriorg, ส้มตำ',
    speakerMemory: {
      vocabulary: ['Kadriorg', 'Ploy'],
      corrections: [{ id: 'c1', heard: 'soome', meant: 'Eesti', lang: 'et' }],
    },
    enSpeakerName: 'Mart',
    thSpeakerName: 'Ploy',
  });
  assert.match(
    instruction,
    /Input audio is strictly Estonian or Thai\. Never interpret Estonian as Finnish, English, Swedish, or any other language\./
  );
  assert.match(instruction, /ä\/ö\/ü\/õ\/š\/ž/);
  assert.match(instruction, /never use Finnish forms like minä, sinä, or kyllä/i);
  assert.match(instruction, /sina\/sinu vs teie\/teid/);
  assert.match(instruction, /ma, sa, ei viitsi, noh, vä/);
  assert.match(instruction, /24-hour Estonian time/);
  assert.match(instruction, /subtracting 543/);
  assert.match(instruction, /Preserve English brands and loanwords/);
  assert.match(instruction, /Relationship preset \(elder, female speaker\)/);
  assert.match(instruction, /Scene: dining\./);
  assert.match(instruction, /Session glossary terms: Bolt, Kadriorg, ส้มตำ\./);
  assert.match(instruction, /Kadriorg, Ploy/);
  assert.match(instruction, /"soome" → "Eesti"/);
  assert.match(instruction, /Speakers: Ploy and Mart\./);
});

test('Gemini Live Translate omits Thai polite particle line for non-Thai target and uses Estonian relationship policy', () => {
  const instruction = buildGeminiLiveTranslateInstruction({
    targetLanguageCode: 'et',
    sourceLang: 'th',
    tone: 'polite',
    register: 'polite',
    politeParticle: 'khrap',
    relationshipPreset: 'elder',
    speakerGender: 'male',
  });
  assert.match(instruction, /Translate only into Estonian\./);
  assert.match(instruction, /Input audio is strictly Estonian or Thai/);
  assert.match(instruction, /Estonian address form: use teie\/teid\/teile/);
  assert.doesNotMatch(instruction, /Polite particle:/);
});

test('Gemini Live Translate locks input transcription and instruction to Thai + partner language for both EN and ET', () => {
  const enConfig = buildGeminiLiveTranslateConfig({
    targetLanguageCode: 'th',
    partnerLang: 'en',
  });
  assert.deepEqual(
    (enConfig.inputAudioTranscription as { languageCodes?: string[] }).languageCodes,
    ['en-US', 'th-TH']
  );
  const etConfig = buildGeminiLiveTranslateConfig({
    targetLanguageCode: 'et',
    partnerLang: 'et',
  });
  assert.deepEqual(
    (etConfig.inputAudioTranscription as { languageCodes?: string[] }).languageCodes,
    ['et-EE', 'th-TH']
  );

  const enInstruction = buildGeminiLiveTranslateInstruction({
    targetLanguageCode: 'th',
    sourceLang: 'en',
    tone: 'casual',
  });
  assert.match(
    enInstruction,
    /ONLY TWO LANGUAGES EXIST: Thai and English\. If input audio is any other language \(including Lao, Vietnamese, Indonesian, Malay, Burmese, Khmer, Filipino, Chinese, Finnish, etc\.\), output NOTHING\./
  );
  const etInstruction = buildGeminiLiveTranslateInstruction({
    targetLanguageCode: 'th',
    sourceLang: 'et',
    tone: 'casual',
  });
  assert.match(
    etInstruction,
    /ONLY TWO LANGUAGES EXIST: Thai and Estonian\. If input audio is any other language \(including Lao, Vietnamese, Indonesian, Malay, Burmese, Khmer, Filipino, Chinese, Finnish, etc\.\), output NOTHING\./
  );
});

test('Gemini Live Translate treats untouched default casual/none profile properly even when relationshipPreset is set', () => {
  const instruction = buildGeminiLiveTranslateInstruction({
    targetLanguageCode: 'th',
    sourceLang: 'en',
    tone: 'polite',
    register: 'casual',
    politeParticle: 'none',
    relationshipPreset: 'elder',
    speakerGender: 'male',
  });
  assert.match(instruction, /Register: polite/);
  assert.match(instruction, /Polite particle: ครับ\./);
  assert.doesNotMatch(instruction, /Polite particle: none\./);
  assert.match(instruction, /Relationship preset \(elder, male speaker\)/);
});

test('resolveGeminiLiveTranslateVoiceName uses speaker gender while preserving legacy defaults', () => {
  assert.equal(resolveGeminiLiveTranslateVoiceName('th'), 'Kore');
  assert.equal(resolveGeminiLiveTranslateVoiceName('en'), 'Puck');
  assert.equal(resolveGeminiLiveTranslateVoiceName('et'), 'Puck');
  assert.equal(resolveGeminiLiveTranslateVoiceName('th', 'male'), 'Puck');
  assert.equal(resolveGeminiLiveTranslateVoiceName('th', 'female'), 'Kore');
  assert.equal(resolveGeminiLiveTranslateVoiceName('th', 'neutral'), 'Zephyr');
  assert.equal(resolveGeminiLiveTranslateVoiceName('en', 'male'), 'Puck');
  assert.equal(resolveGeminiLiveTranslateVoiceName('en', 'female'), 'Kore');
});
