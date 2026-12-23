import test from 'node:test';
import assert from 'node:assert/strict';
import {
  auditThaiRegister,
  isThaiRegisterClean,
  type RegisterAuditInput,
} from './registerAudit.ts';

function input(overrides: Partial<RegisterAuditInput> & { thaiText: string }): RegisterAuditInput {
  return {
    speakerGender: 'neutral',
    relationshipPreset: 'service',
    register: 'polite',
    politeParticle: 'none',
    ...overrides,
  };
}

test('register audit parity vector 1: male service polite ครับ is clean', () => {
  const result = auditThaiRegister(
    input({
      thaiText: 'ขอบคุณครับ',
      speakerGender: 'male',
      relationshipPreset: 'service',
      register: 'polite',
      politeParticle: 'khrap',
    })
  );
  assert.deepEqual(result, []);
  assert.equal(
    isThaiRegisterClean(
      input({
        thaiText: 'ขอบคุณครับ',
        speakerGender: 'male',
        relationshipPreset: 'service',
        register: 'polite',
        politeParticle: 'khrap',
      })
    ),
    true
  );
});

test('register audit parity vector 2: male service with ค่ะ flags maleFemaleParticle', () => {
  const result = auditThaiRegister(
    input({
      thaiText: 'ขอบคุณค่ะ',
      speakerGender: 'male',
      relationshipPreset: 'service',
      register: 'polite',
      politeParticle: 'none',
    })
  );
  assert.deepEqual(result, [
    { issue: 'maleFemaleParticle', token: 'ขอบคุณค่ะ', offset: 0 },
  ]);
});

test('register audit parity vector 3: female elder with ครับ flags femaleMaleParticle', () => {
  const result = auditThaiRegister(
    input({
      thaiText: 'สบายดีไหมครับ',
      speakerGender: 'female',
      relationshipPreset: 'elder',
      register: 'polite',
      politeParticle: 'none',
    })
  );
  assert.deepEqual(result, [
    { issue: 'femaleMaleParticle', token: 'สบายดีไหมครับ', offset: 0 },
  ]);
});

test('register audit parity vector 4: male elder missing polite ending', () => {
  const result = auditThaiRegister(
    input({
      thaiText: 'ไปกินข้าวกัน',
      speakerGender: 'male',
      relationshipPreset: 'elder',
      register: 'polite',
      politeParticle: 'khrap',
    })
  );
  assert.deepEqual(result, [
    { issue: 'missingPoliteEnding', token: 'ไปกินข้าวกัน', offset: 0 },
  ]);
});

test('register audit parity vector 5: male elder with นะ still missing ครับ', () => {
  const result = auditThaiRegister(
    input({
      thaiText: 'ไปกินข้าวกันนะ',
      speakerGender: 'male',
      relationshipPreset: 'elder',
      register: 'polite',
      politeParticle: 'khrap',
    })
  );
  assert.deepEqual(result, [
    { issue: 'missingPoliteEnding', token: 'ไปกินข้าวกันนะ', offset: 0 },
  ]);
});

test('register audit parity vector 6: trivial single-word ครับ is exempt', () => {
  const result = auditThaiRegister(
    input({
      thaiText: 'ครับ',
      speakerGender: 'male',
      relationshipPreset: 'elder',
      register: 'polite',
      politeParticle: 'khrap',
    })
  );
  assert.deepEqual(result, []);
});

test('register audit parity vector 7: neutral friend mixing ครับ and ค่ะ', () => {
  const result = auditThaiRegister(
    input({
      thaiText: 'ได้เลยค่ะ ครับ',
      speakerGender: 'neutral',
      relationshipPreset: 'friend',
      register: 'casual',
      politeParticle: 'none',
    })
  );
  assert.deepEqual(result, [
    { issue: 'mixedGenderParticles', token: 'ครับ', offset: 10 },
  ]);
});

test('register audit parity vector 8: female partner requires no polite ending', () => {
  const result = auditThaiRegister(
    input({
      thaiText: 'ไปไหนมา',
      speakerGender: 'female',
      relationshipPreset: 'partner',
      register: 'casual',
      politeParticle: 'none',
    })
  );
  assert.deepEqual(result, []);
});

test('register audit parity vector 9: female elder flags missing ending and intimate particle', () => {
  const result = auditThaiRegister(
    input({
      thaiText: 'มากินข้าวด้วยกันจ๊ะ',
      speakerGender: 'female',
      relationshipPreset: 'elder',
      register: 'polite',
      politeParticle: 'none',
    })
  );
  assert.deepEqual(result, [
    { issue: 'missingPoliteEnding', token: 'มากินข้าวด้วยกันจ๊ะ', offset: 0 },
    { issue: 'intimateParticleInFormalPreset', token: 'มากินข้าวด้วยกันจ๊ะ', offset: 0 },
  ]);
});

test('register audit parity vector 10: nil preset never flags', () => {
  for (const gender of ['male', 'female', 'neutral'] as const) {
    const result = auditThaiRegister({
      thaiText: 'ไปไหนมา',
      speakerGender: gender,
      relationshipPreset: undefined,
      register: 'polite',
      politeParticle: 'khrap',
    });
    assert.deepEqual(result, []);
    const nullPreset = auditThaiRegister({
      thaiText: 'ไปไหนมา',
      speakerGender: gender,
      relationshipPreset: null,
      register: 'polite',
      politeParticle: 'khrap',
    });
    assert.deepEqual(nullPreset, []);
  }
});

test('register audit handles multi-token offsets, neutral particle mismatch, service preset policy, and quoted speech', () => {
  const mixed = auditThaiRegister(
    input({
      thaiText: 'ได้เลยค่ะ ครับ',
      speakerGender: 'neutral',
      relationshipPreset: 'friend',
      register: 'casual',
      politeParticle: 'none',
    })
  );
  assert.equal(mixed[0]?.offset, 10);

  const mismatch = auditThaiRegister(
    input({
      thaiText: 'ขอบคุณมากเลยนะคะ',
      speakerGender: 'neutral',
      relationshipPreset: 'service',
      register: 'polite',
      politeParticle: 'khrap',
    })
  );
  assert.ok(
    mismatch.some((finding) => finding.issue === 'politeParticleMismatch'),
    JSON.stringify(mismatch)
  );

  // Service preset policy requires polite endings even when the raw profile
  // register still says 'casual'.
  const serviceCasual = auditThaiRegister(
    input({
      thaiText: 'ไปกินข้าวกัน',
      speakerGender: 'male',
      relationshipPreset: 'service',
      register: 'casual',
      politeParticle: 'khrap',
    })
  );
  assert.deepEqual(serviceCasual, [
    { issue: 'missingPoliteEnding', token: 'ไปกินข้าวกัน', offset: 0 },
  ]);

  const original = 'ขอบคุณค่ะ';
  auditThaiRegister(
    input({
      thaiText: original,
      speakerGender: 'male',
      relationshipPreset: 'service',
    })
  );
  assert.equal(original, 'ขอบคุณค่ะ');
});

test('register audit ignores Thai particles inside quoted/reported speech', () => {
  const quotedFemale = auditThaiRegister(
    input({
      thaiText: 'เค้าบอกว่า "ไม่เป็นไรค่ะ" แล้วครับ',
      speakerGender: 'male',
      relationshipPreset: 'service',
      register: 'polite',
      politeParticle: 'khrap',
    })
  );
  assert.deepEqual(quotedFemale, []);

  const quotedCurly = auditThaiRegister(
    input({
      thaiText: 'เธอพูดว่า “ขอบคุณค่ะ” ครับ',
      speakerGender: 'male',
      relationshipPreset: 'elder',
      register: 'polite',
      politeParticle: 'khrap',
    })
  );
  assert.deepEqual(quotedCurly, []);

  const quotedSingle = auditThaiRegister(
    input({
      thaiText: "'ไม่เป็นไรค่ะ' ครับ",
      speakerGender: 'male',
      relationshipPreset: 'service',
      register: 'polite',
      politeParticle: 'khrap',
    })
  );
  assert.deepEqual(quotedSingle, []);
});
