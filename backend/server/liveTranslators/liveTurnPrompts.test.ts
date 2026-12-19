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
