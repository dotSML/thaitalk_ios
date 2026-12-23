import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildGeminiLiveNativeS2SInstruction,
  resolveGeminiLiveNativeLanguageCodes,
} from './geminiLiveNativeLogic.ts';

test('resolveGeminiLiveNativeLanguageCodes locks directional sessions to their source language', () => {
  assert.deepEqual(resolveGeminiLiveNativeLanguageCodes('auto', 'et'), []);
  assert.deepEqual(resolveGeminiLiveNativeLanguageCodes('auto', 'en'), []);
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
});
