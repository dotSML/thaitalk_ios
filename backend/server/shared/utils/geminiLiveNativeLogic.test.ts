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

test('Native S2S instruction maps all directional pairs, default names/scene, and gender wording', () => {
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
      directionRule: 'The speaker speaks English. Translate every spoken phrase into Thai.',
    },
    {
      direction: 'th-to-en',
      partnerLang: 'en',
      pair: 'Thai to English',
      directionRule: 'The speaker speaks Thai. Translate every spoken phrase into English.',
    },
    {
      direction: 'et-to-th',
      partnerLang: 'et',
      pair: 'Estonian to Thai',
      directionRule: 'The speaker speaks Estonian. Translate every spoken phrase into Thai.',
    },
    {
      direction: 'th-to-et',
      partnerLang: 'et',
      pair: 'Thai to Estonian',
      directionRule: 'The speaker speaks Thai. Translate every spoken phrase into Estonian.',
    },
    {
      direction: 'auto',
      partnerLang: 'en',
      pair: 'Thai and English',
      directionRule:
        'Detect whether the speaker is speaking Thai or English. Translate Thai speech into English, and English speech into Thai.',
    },
  ];
  for (const item of cases) {
    const instruction = buildGeminiLiveNativeS2SInstruction({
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

  const maleFemale = buildGeminiLiveNativeS2SInstruction({
    direction: 'auto',
    partnerLang: 'en',
    tone: 'polite',
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
  });
  assert.match(
    maleFemale,
    /Speaker genders: English speaker is male \(use ครับ\/นะครับ when translating their speech into Thai\); Thai speaker is female Thai speaker\./
  );
  assert.match(maleFemale, /Thai speaker is female Thai speaker\. Never mix ครับ with ค่ะ\/คะ in one output\./);

  const femaleMale = buildGeminiLiveNativeS2SInstruction({
    direction: 'auto',
    partnerLang: 'et',
    tone: 'polite',
    enSpeakerName: 'Mart',
    thSpeakerName: 'Ploy',
    enSpeakerGender: 'female',
    thSpeakerGender: 'male',
  });
  assert.match(
    femaleMale,
    /Speaker genders: Estonian speaker is female \(use ค่ะ\/คะ\/นะคะ when translating their speech into Thai\); Thai speaker is male Thai speaker\./
  );

  const neutralBoth = buildGeminiLiveNativeS2SInstruction({
    direction: 'auto',
    partnerLang: 'en',
    tone: 'casual',
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
    enSpeakerGender: 'neutral',
    thSpeakerGender: 'neutral',
  });
  assert.match(
    neutralBoth,
    /Speaker genders: English speaker is neutral \(use natural gender-neutral polite Thai or one consistent particle family when translating their speech into Thai\); Thai speaker is Thai speaker\./
  );

  const thOnly = buildGeminiLiveNativeS2SInstruction({
    direction: 'auto',
    partnerLang: 'en',
    tone: 'casual',
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
    thSpeakerGender: 'male',
  });
  assert.match(
    thOnly,
    /Speaker genders: English speaker is neutral \(use natural gender-neutral polite Thai or one consistent particle family when translating their speech into Thai\); Thai speaker is male Thai speaker\./
  );

  const profilePreset = buildGeminiLiveNativeS2SInstruction({
    direction: 'th-to-et',
    partnerLang: 'et',
    tone: 'polite',
    enSpeakerName: 'Mart',
    thSpeakerName: 'Ploy',
    enSpeakerGender: 'male',
    thSpeakerGender: 'neutral',
    partnerProfile: {
      politeParticle: 'none',
      register: 'casual',
      customGlossary: {},
      relationshipPreset: 'service',
    },
  });
  assert.match(profilePreset, /Relationship preset \(service, male speaker\)/);
  assert.match(profilePreset, /Estonian address form: use teie\/teid\/teile to staff/);
});

test('Native S2S instruction caps memory, glossary, and partnerProfile glossary fields', () => {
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
  const instruction = buildGeminiLiveNativeS2SInstruction({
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

test('resolveGeminiLiveNativeLanguageCodes locks mismatched direction inputs to partnerLang', () => {
  // Locked existing behavior: auto/directional helpers derive codes from partnerLang.
  assert.deepEqual(resolveGeminiLiveNativeLanguageCodes('en-to-th', 'et'), ['et-EE']);
  assert.deepEqual(resolveGeminiLiveNativeLanguageCodes('th-to-en', 'et'), ['th-TH']);
  assert.deepEqual(resolveGeminiLiveNativeLanguageCodes('th-to-et', 'en'), ['th-TH']);
  assert.deepEqual(resolveGeminiLiveNativeLanguageCodes('auto', 'en'), ['en-US', 'th-TH']);
  assert.deepEqual(resolveGeminiLiveNativeLanguageCodes('auto', 'et'), ['et-EE', 'th-TH']);
});
