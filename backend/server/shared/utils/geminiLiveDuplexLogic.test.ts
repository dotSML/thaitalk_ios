import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDuplexSilencePcmBase64,
  buildGeminiLiveDuplexInteractionConfig,
  buildGeminiLiveDuplexInterpretationInstruction,
  GEMINI_LIVE_DUPLEX_MODEL,
  resamplePcm16Base64ForDuplex,
  resolveDuplexDirectionTarget,
  resolveDuplexLanguagePair,
} from './geminiLiveDuplexLogic.ts';

test('Duplex instruction covers direction, names, tone, glossary and memory', () => {
  const instruction = buildGeminiLiveDuplexInterpretationInstruction({
    direction: 'auto',
    partnerLang: 'en',
    tone: 'polite',
    enSpeakerName: 'Alex',
    thSpeakerName: 'Mali',
    scenePreset: 'medical',
    sessionGlossary: 'allergy, penicillin',
    speakerMemory: {
      vocabulary: ['Somchai'],
      corrections: [
        { id: 'c1', heard: 'Som chai', meant: 'Somchai', lang: 'th' },
      ],
    },
  });
  assert.match(instruction, /Thai and English/);
  assert.match(instruction, /Alex/);
  assert.match(instruction, /Mali/);
  assert.match(instruction, /only the translation/i);
  assert.match(instruction, /medical/);
  assert.match(instruction, /allergy/);
  assert.match(instruction, /Somchai/);
  assert.match(instruction, /Som chai/);
  assert.match(
    instruction,
    /ONLY TWO LANGUAGES EXIST: Thai and English\. If input audio is any other language \(including Lao, Vietnamese, Indonesian, Malay, Burmese, Khmer, Filipino, Chinese, Finnish, etc\.\), output NOTHING\./
  );
});

test('Duplex instruction adds Estonian source lock, ET accuracy guidance, and optional speaker gender/relationship guidance', () => {
  const etInstruction = buildGeminiLiveDuplexInterpretationInstruction({
    direction: 'auto',
    partnerLang: 'et',
    tone: 'polite',
    enSpeakerName: 'Mart',
    thSpeakerName: 'Ploy',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    relationshipPreset: 'elder',
  });
  assert.match(
    etInstruction,
    /ONLY TWO LANGUAGES EXIST: Thai and Estonian\. If input audio is any other language \(including Lao, Vietnamese, Indonesian, Malay, Burmese, Khmer, Filipino, Chinese, Finnish, etc\.\), output NOTHING\./
  );
  assert.match(etInstruction, /Input audio is strictly Estonian or Thai/);
  assert.match(etInstruction, /idiomatic spoken Estonian/);
  assert.match(etInstruction, /never use Finnish forms \(minä, sinä, kyllä\)/);
  assert.match(etInstruction, /24-hour Estonian time/);
  assert.match(etInstruction, /subtracting 543/);
  assert.match(etInstruction, /Preserve English brands and loanwords/);
  assert.match(etInstruction, /Speaker genders: Estonian speaker is male, Thai speaker is female/);
  assert.match(etInstruction, /Relationship preset \(elder, male speaker\)/);
});

test('Duplex interaction config uses store=false, low thinking, preset voice and 16k PCM', () => {
  const config = buildGeminiLiveDuplexInteractionConfig({
    instruction: 'interpret',
  });
  assert.equal(config.model, GEMINI_LIVE_DUPLEX_MODEL);
  assert.equal(config.store, false);
  assert.equal(config.system_instruction, 'interpret');
  const gen = config.generation_config as Record<string, unknown>;
  assert.equal(gen.thinking_level, 'low');
  assert.deepEqual(gen.speech_config, [{ voice: 'Fola' }]);
  assert.deepEqual(gen.audio_config, {
    input_stream: 'audio/pcm;rate=16000',
  });
});

test('Duplex language pair resolution honors direction locks and detects auto language', () => {
  assert.deepEqual(resolveDuplexDirectionTarget('en-to-th', 'en'), 'th');
  assert.deepEqual(resolveDuplexDirectionTarget('th-to-et', 'et'), 'et');
  assert.equal(resolveDuplexDirectionTarget('auto', 'en'), null);

  assert.deepEqual(
    resolveDuplexLanguagePair({
      direction: 'auto',
      partnerLang: 'en',
      sourceText: 'สวัสดีครับ',
    }),
    { sourceLang: 'th', targetLang: 'en' }
  );
  assert.deepEqual(
    resolveDuplexLanguagePair({
      direction: 'auto',
      partnerLang: 'et',
      sourceText: 'Tere hommikust',
    }),
    { sourceLang: 'et', targetLang: 'th' }
  );
  assert.deepEqual(
    resolveDuplexLanguagePair({
      direction: 'th-to-en',
      partnerLang: 'en',
      sourceText: 'hello',
    }),
    { sourceLang: 'th', targetLang: 'en' }
  );
});

test('Duplex 8k to 16k resampling duplicates/interpolates PCM16 samples and 16k passes through', () => {
  const pcm8k = Buffer.alloc(4);
  pcm8k.writeInt16LE(1000, 0);
  pcm8k.writeInt16LE(3000, 2);
  const b64 = pcm8k.toString('base64');
  assert.equal(resamplePcm16Base64ForDuplex(b64, 16000), b64);
  const out = Buffer.from(resamplePcm16Base64ForDuplex(b64, 8000), 'base64');
  assert.equal(out.length, 8);
  assert.equal(out.readInt16LE(0), 1000);
  assert.equal(out.readInt16LE(2), 1000);
  assert.equal(out.readInt16LE(4), 2000);
  assert.equal(out.readInt16LE(6), 3000);
});

test('Duplex silence keepalive produces 100ms of 16k zero PCM', () => {
  const silence = Buffer.from(buildDuplexSilencePcmBase64(), 'base64');
  assert.equal(silence.length, 16000 * 2 * 0.1);
  assert.ok(silence.every((byte) => byte === 0));
});
