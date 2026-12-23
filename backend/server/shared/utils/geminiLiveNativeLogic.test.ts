import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildGeminiLiveNativeS2SInstruction,
  resolveGeminiLiveNativeLanguageCodes,
} from './geminiLiveNativeLogic.ts';

test('resolveGeminiLiveNativeLanguageCodes locks auto and directional sessions to the two-language pair', () => {
  assert.deepEqual(resolveGeminiLiveNativeLanguageCodes('auto', 'et'), [
    'et-EE',
    'th-TH',
  ]);
  assert.deepEqual(resolveGeminiLiveNativeLanguageCodes('auto', 'en'), [
    'en-US',
    'th-TH',
  ]);
  assert.deepEqual(resolveGeminiLiveNativeLanguageCodes('et-to-th', 'et'), [
    'et-EE',
  ]);
  assert.deepEqual(resolveGeminiLiveNativeLanguageCodes('en-to-th', 'en'), [
    'en-US',
  ]);
  assert.deepEqual(resolveGeminiLiveNativeLanguageCodes('th-to-en', 'en'), [
    'th-TH',
  ]);
  assert.deepEqual(resolveGeminiLiveNativeLanguageCodes('th-to-et', 'et'), [
    'th-TH',
  ]);
});

test('buildGeminiLiveNativeS2SInstruction adds Estonian source lock and anti-Finnish accuracy guidance for ET partners', () => {
  const etInstruction = buildGeminiLiveNativeS2SInstruction({
    direction: 'auto',
    partnerLang: 'et',
    tone: 'polite',
    enSpeakerName: 'Mart',
    thSpeakerName: 'Ploy',
  });
  assert.match(
    etInstruction,
    /ONLY TWO LANGUAGES EXIST: Thai and Estonian\. If input audio is any other language \(including Lao, Vietnamese, Indonesian, Malay, Burmese, Khmer, Filipino, Chinese, Finnish, etc\.\), output NOTHING\./
  );
  assert.match(
    etInstruction,
    /Input audio is strictly Estonian or Thai\. Never interpret Estonian as Finnish, English, Swedish, or any other language\./
  );
  assert.match(etInstruction, /idiomatic spoken Estonian/);
  assert.match(etInstruction, /never use Finnish forms \(minä, sinä, kyllä\)/);
  assert.match(etInstruction, /sina\/sinu vs teie\/teid/);
  assert.match(etInstruction, /ma, sa, ei viitsi, noh, vä/);
  assert.match(etInstruction, /24-hour Estonian time/);
  assert.match(etInstruction, /subtracting 543/);
  assert.match(etInstruction, /Preserve English brands and loanwords/);

  const enInstruction = buildGeminiLiveNativeS2SInstruction({
    direction: 'en-to-th',
    partnerLang: 'en',
    tone: 'polite',
    enSpeakerName: 'Alex',
    thSpeakerName: 'Mali',
  });
  assert.doesNotMatch(enInstruction, /Never interpret Estonian as Finnish/);
  assert.match(
    enInstruction,
    /ONLY TWO LANGUAGES EXIST: Thai and English\. If input audio is any other language \(including Lao, Vietnamese, Indonesian, Malay, Burmese, Khmer, Filipino, Chinese, Finnish, etc\.\), output NOTHING\./
  );
});

test('buildGeminiLiveNativeS2SInstruction supports optional speaker gender and relationship preset guidance backward-compatibly', () => {
  const instruction = buildGeminiLiveNativeS2SInstruction({
    direction: 'auto',
    partnerLang: 'et',
    tone: 'polite',
    enSpeakerName: 'Mart',
    thSpeakerName: 'Ploy',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    relationshipPreset: 'elder',
  });
  assert.match(instruction, /Speaker genders: Estonian speaker is male/);
  assert.match(instruction, /Thai speaker is female/);
  assert.match(instruction, /Relationship preset \(elder, male speaker\)/);
  assert.match(instruction, /Estonian address form: use teie\/teid\/teile/);
});
