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
  assert.ok(toTh.systemInstruction.length < 3350);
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
  assert.ok(toPartner.systemInstruction.length < 2750);
  assert.match(toPartner.turnPrompt, /<source_utterance lang="th" target="et">/);
});
