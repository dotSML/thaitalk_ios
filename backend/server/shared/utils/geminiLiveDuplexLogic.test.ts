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

test('Duplex instruction maps every direction pair, default names/scene, and partner preset fallback', () => {
  const cases: Array<{
    direction: 'en-to-th' | 'th-to-en' | 'et-to-th' | 'th-to-et' | 'auto';
    partnerLang: 'en' | 'et';
    pair: string;
    directionRule: string;
  }> = [
    {
      direction: 'en-to-th',
      partnerLang: 'en',
      pair: 'English to Thai',
      directionRule: 'Translate English speech into Thai.',
    },
    {
      direction: 'th-to-en',
      partnerLang: 'en',
      pair: 'Thai to English',
      directionRule: 'Translate Thai speech into English.',
    },
    {
      direction: 'et-to-th',
      partnerLang: 'et',
      pair: 'Estonian to Thai',
      directionRule: 'Translate Estonian speech into Thai.',
    },
    {
      direction: 'th-to-et',
      partnerLang: 'et',
      pair: 'Thai to Estonian',
      directionRule: 'Translate Thai speech into Estonian.',
    },
    {
      direction: 'auto',
      partnerLang: 'et',
      pair: 'Thai and Estonian',
      directionRule:
        'Translate Thai speech into Estonian and Estonian speech into Thai.',
    },
  ];
  for (const item of cases) {
    const instruction = buildGeminiLiveDuplexInterpretationInstruction({
      direction: item.direction,
      partnerLang: item.partnerLang,
      tone: 'casual',
      enSpeakerName: '',
      thSpeakerName: '',
    });
    assert.ok(
      instruction.includes(
        `for a ${item.pair} conversation between the Thai speaker and the partner.`
      ),
      instruction
    );
    assert.ok(instruction.includes(item.directionRule), instruction);
    assert.match(instruction, /Scene: everyday\./);
    if (item.partnerLang === 'et') {
      assert.match(instruction, /Input audio is strictly Estonian or Thai\./);
      assert.match(instruction, /Estonian <-> Thai accuracy:/);
    } else {
      assert.doesNotMatch(instruction, /Input audio is strictly Estonian or Thai\./);
    }
  }

  const profilePreset = buildGeminiLiveDuplexInterpretationInstruction({
    direction: 'th-to-et',
    partnerLang: 'et',
    tone: 'polite',
    enSpeakerName: 'Mart',
    thSpeakerName: 'Ploy',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    partnerProfile: {
      politeParticle: 'none',
      register: 'casual',
      customGlossary: {},
      relationshipPreset: 'service',
    },
  });
  assert.match(profilePreset, /Speaker genders: Estonian speaker is male, Thai speaker is female/);
  assert.match(profilePreset, /Relationship preset \(service, male speaker\)/);
  assert.match(profilePreset, /Estonian address form: use teie\/teid\/teile to staff/);

  const thGenderOnly = buildGeminiLiveDuplexInterpretationInstruction({
    direction: 'auto',
    partnerLang: 'en',
    tone: 'casual',
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
    thSpeakerGender: 'female',
  });
  assert.match(thGenderOnly, /Speaker genders: English speaker is neutral, Thai speaker is female/);
});

test('Duplex instruction caps memory, glossary, and partnerProfile glossary fields', () => {
  const vocabulary = Array.from({ length: 70 }, (_, i) => `V${i}_${'v'.repeat(80)}`);
  const corrections = Array.from({ length: 40 }, (_, i) => ({
    id: `c${i}`,
    heard: `H${i}_${'h'.repeat(80)}`,
    meant: `M${i}_${'m'.repeat(80)}`,
    lang: 'th' as const,
  }));
  const glossary = Array.from(
    { length: 40 },
    (_, i) => `Term_${i}_${'x'.repeat(60)}`
  ).join(', ');
  const customGlossary = Object.fromEntries(
    Array.from({ length: 30 }, (_, i) => [
      `Key_${i}_${'k'.repeat(60)}`,
      `Val_${i}_${'z'.repeat(60)}`,
    ])
  );
  const instruction = buildGeminiLiveDuplexInterpretationInstruction({
    direction: 'auto',
    partnerLang: 'en',
    tone: 'polite',
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
    speakerMemory: { vocabulary, corrections },
    sessionGlossary: glossary,
    partnerProfile: {
      politeParticle: 'none',
      register: 'casual',
      customGlossary,
    },
  });
  assert.match(
    instruction,
    new RegExp(`Known vocabulary: V0_${'v'.repeat(61)}, V1_${'v'.repeat(61)}, `)
  );
  assert.ok(!instruction.includes('V64_'));
  assert.equal((instruction.match(/ means "/g) ?? []).length, 32);
  assert.ok(
    instruction.includes(
      `"H8_${'h'.repeat(61)}" means "M8_${'m'.repeat(61)}"`
    )
  );
  assert.ok(!instruction.includes('"H7_'));
  assert.ok(
    instruction.includes(
      `Glossary terms to recognize accurately: Term_0_${'x'.repeat(41)}`
    )
  );
  assert.ok(!instruction.includes('Term_32_'));
  const glossaryLine = instruction
    .split('\n')
    .find((line) => line.startsWith('Preferred glossary mappings:'));
  assert.ok(glossaryLine);
  assert.equal((glossaryLine.match(/; /g) ?? []).length, 23);
  assert.ok(glossaryLine.includes(`"Key_0_${'k'.repeat(42)}" -> "Val_0_${'z'.repeat(42)}"`));
  assert.ok(!glossaryLine.includes('Key_24_'));
});

test('Duplex interaction config trims/falls back voice, ignores inputSampleRate, and handles resample/silence edges', () => {
  const trimmed = buildGeminiLiveDuplexInteractionConfig({
    instruction: 'interpret',
    voiceName: '  Kore  ',
    inputSampleRate: 8000,
  });
  const trimmedGen = trimmed.generation_config as {
    speech_config: Array<{ voice: string }>;
    audio_config: { input_stream: string };
  };
  assert.equal(trimmedGen.speech_config[0]?.voice, 'Kore');
  assert.equal(trimmedGen.audio_config.input_stream, 'audio/pcm;rate=16000');

  const fallback = buildGeminiLiveDuplexInteractionConfig({
    instruction: 'interpret',
    voiceName: '   ',
  });
  const fallbackGen = fallback.generation_config as {
    speech_config: Array<{ voice: string }>;
  };
  assert.equal(fallbackGen.speech_config[0]?.voice, 'Fola');

  assert.equal(resamplePcm16Base64ForDuplex('', 8000), '');
  const oddByte = Buffer.from([1]).toString('base64');
  assert.equal(resamplePcm16Base64ForDuplex(oddByte, 8000), '');
  const zeroDurationSilence = Buffer.from(
    buildDuplexSilencePcmBase64(16000, 0),
    'base64'
  );
  assert.equal(zeroDurationSilence.length, 2);
  const eightKHzSilence = Buffer.from(
    buildDuplexSilencePcmBase64(8000, 50),
    'base64'
  );
  assert.equal(eightKHzSilence.length, 800);
  assert.ok(eightKHzSilence.every((byte) => byte === 0));
});

test('Duplex language resolution locks mismatched inputs to partnerLang and handles empty/sample autos', () => {
  // Locked existing behavior: directional helpers derive the target/source from partnerLang.
  assert.equal(resolveDuplexDirectionTarget('th-to-en', 'et'), 'et');
  assert.equal(resolveDuplexDirectionTarget('en-to-th', 'et'), 'th');
  assert.equal(resolveDuplexDirectionTarget('th-to-et', 'en'), 'en');
  assert.equal(resolveDuplexDirectionTarget('auto', 'et'), null);

  assert.deepEqual(
    resolveDuplexLanguagePair({ direction: 'th-to-en', partnerLang: 'et' }),
    { sourceLang: 'th', targetLang: 'et' }
  );
  assert.deepEqual(
    resolveDuplexLanguagePair({ direction: 'en-to-th', partnerLang: 'et' }),
    { sourceLang: 'et', targetLang: 'th' }
  );
  assert.deepEqual(
    resolveDuplexLanguagePair({ direction: 'auto', partnerLang: 'en' }),
    { sourceLang: 'en', targetLang: 'th' }
  );
  assert.deepEqual(
    resolveDuplexLanguagePair({ direction: 'auto', partnerLang: 'et' }),
    { sourceLang: 'et', targetLang: 'th' }
  );
  assert.deepEqual(
    resolveDuplexLanguagePair({
      direction: 'auto',
      partnerLang: 'en',
      outputText: 'สวัสดี',
    }),
    { sourceLang: 'en', targetLang: 'th' }
  );
  assert.deepEqual(
    resolveDuplexLanguagePair({
      direction: 'auto',
      partnerLang: 'et',
      outputText: 'Hello there',
    }),
    { sourceLang: 'th', targetLang: 'et' }
  );
  assert.deepEqual(
    resolveDuplexLanguagePair({
      direction: 'auto',
      partnerLang: 'et',
      sourceText: 'Hello there',
    }),
    { sourceLang: 'et', targetLang: 'th' }
  );
  assert.deepEqual(
    resolveDuplexLanguagePair({
      direction: 'auto',
      partnerLang: 'en',
      sourceText: '   ',
      outputText: 'สวัสดี',
    }),
    { sourceLang: 'en', targetLang: 'th' }
  );
});
