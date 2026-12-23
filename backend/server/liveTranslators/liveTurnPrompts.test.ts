import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyPartnerProfileToInstruction,
  buildLiveLlmTurnPrompts,
} from './liveTurnPrompts.ts';

test('buildLiveLlmTurnPrompts includes partnerProfile register, particle, and glossary in systemInstruction', () => {
  const { systemInstruction, turnPrompt } = buildLiveLlmTurnPrompts({
    partnerLang: 'en',
    tone: 'couple',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
    directionLock: 'to-th',
    text: 'See you soon',
    sourceLang: 'en',
    targetLang: 'th',
    speakerGender: 'male',
    partnerProfile: {
      politeParticle: 'khrap',
      register: 'formal',
      customGlossary: { Siam: 'สยาม' },
    },
  });
  assert.match(systemInstruction, /Register: formal\./);
  assert.match(systemInstruction, /Polite particle: ครับ\./);
  assert.match(systemInstruction, /Preferred glossary: "Siam" -> "สยาม"\./);
  assert.match(turnPrompt, /See you soon/);
});

test('applyPartnerProfileToInstruction appends profile guidance only when provided', () => {
  assert.equal(applyPartnerProfileToInstruction('BASE'), 'BASE');
  assert.equal(applyPartnerProfileToInstruction('BASE', null), 'BASE');
  const withProfile = applyPartnerProfileToInstruction('BASE', {
    politeParticle: 'kha',
    register: 'polite',
    customGlossary: {},
  });
  assert.match(withProfile, /^BASE\nRegister: polite\./);
  assert.match(withProfile, /Polite particle: ค่ะ\./);
});

test('buildLiveLlmTurnPrompts propagates tightened prompt guidance and stays compact for both directions', () => {
  const toTh = buildLiveLlmTurnPrompts({
    partnerLang: 'et',
    tone: 'polite',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
    directionLock: 'to-th',
    text: 'Kas sa saad mulle locationi saata?',
    sourceLang: 'et',
    targetLang: 'th',
    speakerGender: 'male',
  });
  assert.match(toTh.systemInstruction, /three knocks/);
  assert.match(toTh.systemInstruction, /Code-switching/);
  assert.match(toTh.systemInstruction, /Short 1–3 word replies/);
  assert.match(toTh.systemInstruction, /6b\. Estonian → Thai/);
  assert.match(toTh.systemInstruction, /1\. Output ONLY/);
  assert.match(toTh.systemInstruction, /ONLY TWO LANGUAGES EXIST IN THIS CONVERSATION: Thai and Estonian\./);
  assert.ok(toTh.systemInstruction.length < 3500);
  assert.match(toTh.turnPrompt, /<source_utterance lang="et" target="th">/);

  const toPartner = buildLiveLlmTurnPrompts({
    partnerLang: 'et',
    tone: 'couple',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
    directionLock: 'to-partner',
    text: 'คืนนี้เจอกันสามทุ่มนะ',
    sourceLang: 'th',
    targetLang: 'et',
    speakerGender: 'female',
  });
  assert.match(toPartner.systemInstruction, /สามทุ่ม ↔ 9 PM \/ kell üheksa õhtul/);
  assert.match(toPartner.systemInstruction, /6\. For Estonian output, write idiomatic, native Estonian \(never Finnish\)/);
  assert.doesNotMatch(toPartner.systemInstruction, /Estonian → Thai/);
  assert.ok(toPartner.systemInstruction.length < 2900);
  assert.match(toPartner.turnPrompt, /<source_utterance lang="th" target="et">/);
});

test('live system instructions resolve Thai polite particles from the active speaker gender and omit them for non-Thai targets', () => {
  const baseParams = {
    partnerLang: 'en' as const,
    tone: 'polite' as const,
    enSpeakerGender: 'male' as const,
    thSpeakerGender: 'female' as const,
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
    directionLock: 'to-th' as const,
    text: 'See you soon',
    sourceLang: 'en' as const,
    targetLang: 'th' as const,
  };

  const maleWithKha = buildLiveLlmTurnPrompts({
    ...baseParams,
    speakerGender: 'male',
    partnerProfile: {
      politeParticle: 'kha',
      register: 'polite',
      customGlossary: {},
    },
  });
  assert.match(maleWithKha.systemInstruction, /Polite particle: ครับ\./);
  assert.doesNotMatch(maleWithKha.systemInstruction, /Polite particle: ค่ะ\./);

  const femaleWithKhrap = buildLiveLlmTurnPrompts({
    ...baseParams,
    speakerGender: 'female',
    partnerProfile: {
      politeParticle: 'khrap',
      register: 'polite',
      customGlossary: {},
    },
  });
  assert.match(femaleWithKhrap.systemInstruction, /Polite particle: ค่ะ\./);
  assert.doesNotMatch(femaleWithKhrap.systemInstruction, /Polite particle: ครับ\./);

  const maleWithNone = buildLiveLlmTurnPrompts({
    ...baseParams,
    speakerGender: 'male',
    partnerProfile: {
      politeParticle: 'none',
      register: 'casual',
      customGlossary: {},
    },
  });
  // Untouched iOS default profile with tone polite must not emit casual/none.
  assert.match(maleWithNone.systemInstruction, /Register: polite\./);
  assert.match(maleWithNone.systemInstruction, /Polite particle: ครับ\./);
  assert.doesNotMatch(maleWithNone.systemInstruction, /Polite particle: none\./);
  assert.doesNotMatch(maleWithNone.systemInstruction, /Register: casual\./);

  const neutralWithKha = buildLiveLlmTurnPrompts({
    ...baseParams,
    speakerGender: 'neutral',
    partnerProfile: {
      politeParticle: 'kha',
      register: 'polite',
      customGlossary: {},
    },
  });
  assert.match(neutralWithKha.systemInstruction, /Polite particle: ค่ะ\./);

  const toPartner = buildLiveLlmTurnPrompts({
    partnerLang: 'et',
    tone: 'polite',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
    directionLock: 'to-partner',
    text: 'Then we meet at nine',
    sourceLang: 'th',
    targetLang: 'et',
    speakerGender: 'female',
    partnerProfile: {
      politeParticle: 'khrap',
      register: 'formal',
      customGlossary: { Siam: 'สยาม' },
    },
  });
  assert.doesNotMatch(toPartner.systemInstruction, /Polite particle:/);
  assert.match(toPartner.systemInstruction, /Register: formal\./);
  assert.match(toPartner.systemInstruction, /Preferred glossary: "Siam" -> "สยาม"\./);

  const directMale = applyPartnerProfileToInstruction(
    'BASE',
    { politeParticle: 'kha', register: 'polite', customGlossary: {} },
    { speakerGender: 'male', targetLang: 'th' }
  );
  assert.match(directMale, /Polite particle: ครับ\./);
  assert.doesNotMatch(directMale, /Polite particle: ค่ะ\./);
});

test('untouched default PartnerProfile does not downgrade polite/couple tone in live prompts and derives polite particles from speaker gender', () => {
  const untouchedDefault = {
    politeParticle: 'none' as const,
    register: 'casual' as const,
    customGlossary: {},
  };
  const base = {
    partnerLang: 'et' as const,
    enSpeakerGender: 'male' as const,
    thSpeakerGender: 'female' as const,
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
    directionLock: 'to-th' as const,
    text: 'Kas sa saad mulle locationi saata?',
    sourceLang: 'et' as const,
    targetLang: 'th' as const,
    partnerProfile: untouchedDefault,
  };

  const politeMale = buildLiveLlmTurnPrompts({
    ...base,
    tone: 'polite',
    speakerGender: 'male',
  });
  assert.match(politeMale.systemInstruction, /Register: polite\./);
  assert.match(politeMale.systemInstruction, /Polite particle: ครับ\./);
  assert.doesNotMatch(politeMale.systemInstruction, /Register: casual\./);
  assert.doesNotMatch(politeMale.systemInstruction, /Polite particle: none\./);

  const politeFemale = buildLiveLlmTurnPrompts({
    ...base,
    tone: 'polite',
    speakerGender: 'female',
  });
  assert.match(politeFemale.systemInstruction, /Register: polite\./);
  assert.match(politeFemale.systemInstruction, /Polite particle: ค่ะ\./);
  assert.doesNotMatch(politeFemale.systemInstruction, /Polite particle: none\./);

  const coupleMale = buildLiveLlmTurnPrompts({
    ...base,
    tone: 'couple',
    speakerGender: 'male',
  });
  assert.match(coupleMale.systemInstruction, /Register: couple\./);
  assert.doesNotMatch(coupleMale.systemInstruction, /Register: casual\./);
  assert.doesNotMatch(coupleMale.systemInstruction, /Polite particle: none\./);

  const casualExplicit = buildLiveLlmTurnPrompts({
    ...base,
    tone: 'casual',
    speakerGender: 'male',
  });
  assert.match(casualExplicit.systemInstruction, /Register: casual\./);
  assert.match(casualExplicit.systemInstruction, /Polite particle: none\./);

  const toPartnerPolite = buildLiveLlmTurnPrompts({
    ...base,
    tone: 'polite',
    directionLock: 'to-partner',
    text: 'คืนนี้เจอกันสามทุ่มนะ',
    sourceLang: 'th',
    targetLang: 'et',
    speakerGender: 'female',
  });
  assert.match(toPartnerPolite.systemInstruction, /Register: polite\./);
  assert.doesNotMatch(toPartnerPolite.systemInstruction, /Polite particle:/);
  assert.doesNotMatch(toPartnerPolite.systemInstruction, /Register: casual\./);
});

test('elder/service relationship presets with untouched default profile never emit Polite particle: none and derive speaker-gender particles', () => {
  const untouchedDefault = {
    politeParticle: 'none' as const,
    register: 'casual' as const,
    customGlossary: {},
  };
  const base = {
    partnerLang: 'en' as const,
    tone: 'couple' as const,
    enSpeakerGender: 'male' as const,
    thSpeakerGender: 'female' as const,
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
    directionLock: 'to-th' as const,
    text: 'Thank you.',
    sourceLang: 'en' as const,
    targetLang: 'th' as const,
  };
  for (const relationshipPreset of ['elder', 'service'] as const) {
    const male = buildLiveLlmTurnPrompts({
      ...base,
      speakerGender: 'male',
      partnerProfile: { ...untouchedDefault, relationshipPreset },
    });
    assert.match(male.systemInstruction, /Register: polite\./);
    assert.match(male.systemInstruction, /Polite particle: ครับ\./);
    assert.doesNotMatch(male.systemInstruction, /Polite particle: none\./);
    assert.doesNotMatch(male.systemInstruction, /Register: casual\./);

    const female = buildLiveLlmTurnPrompts({
      ...base,
      speakerGender: 'female',
      partnerProfile: { ...untouchedDefault, relationshipPreset },
    });
    assert.match(female.systemInstruction, /Polite particle: ค่ะ\./);
    assert.doesNotMatch(female.systemInstruction, /Polite particle: none\./);

    const neutral = buildLiveLlmTurnPrompts({
      ...base,
      speakerGender: 'neutral',
      partnerProfile: { ...untouchedDefault, relationshipPreset },
    });
    assert.doesNotMatch(neutral.systemInstruction, /Polite particle: none\./);
  }
});
