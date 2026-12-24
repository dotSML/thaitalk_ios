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

test('register audit enforces exact trivial thresholds and stable same-offset ordering', () => {
  const sixLetters = auditThaiRegister(
    input({
      thaiText: 'ขอบคุณม',
      speakerGender: 'male',
      relationshipPreset: 'service',
      register: 'polite',
      politeParticle: 'khrap',
    })
  );
  assert.deepEqual(sixLetters, [
    { issue: 'missingPoliteEnding', token: 'ขอบคุณม', offset: 0 },
  ]);

  const fiveLettersOneToken = auditThaiRegister(
    input({
      thaiText: 'ขอบคณ',
      speakerGender: 'male',
      relationshipPreset: 'service',
      register: 'polite',
      politeParticle: 'khrap',
    })
  );
  assert.deepEqual(fiveLettersOneToken, []);

  const twoTokens = auditThaiRegister(
    input({
      thaiText: 'ขอบ ดี',
      speakerGender: 'male',
      relationshipPreset: 'service',
      register: 'polite',
      politeParticle: 'khrap',
    })
  );
  assert.deepEqual(twoTokens, [
    { issue: 'missingPoliteEnding', token: 'ดี', offset: 4 },
  ]);

  const sameOffset = auditThaiRegister(
    input({
      thaiText: 'กินข้าวด้วยกันอ่ะ',
      speakerGender: 'male',
      relationshipPreset: 'elder',
      register: 'polite',
      politeParticle: 'khrap',
    })
  );
  assert.deepEqual(sameOffset, [
    { issue: 'missingPoliteEnding', token: 'กินข้าวด้วยกันอ่ะ', offset: 0 },
    { issue: 'intimateParticleInFormalPreset', token: 'กินข้าวด้วยกันอ่ะ', offset: 0 },
  ]);
});

test('register audit handles unclosed mismatched quotes and friend/partner/neutral policy branches', () => {
  const unclosedDouble = 'ขอบคุณค่ะ "ไม่เป็นไร';
  const unclosedDoubleResult = auditThaiRegister(
    input({
      thaiText: unclosedDouble,
      speakerGender: 'male',
      relationshipPreset: 'service',
      register: 'polite',
      politeParticle: 'khrap',
    })
  );
  assert.deepEqual(unclosedDoubleResult, [
    { issue: 'maleFemaleParticle', token: 'ขอบคุณค่ะ', offset: 0 },
    {
      issue: 'missingPoliteEnding',
      token: 'ไม่เป็นไร',
      offset: unclosedDouble.indexOf('ไม่เป็นไร'),
    },
  ]);

  const mismatched = '“ขอบคุณค่ะ" ครับ';
  const mismatchedResult = auditThaiRegister(
    input({
      thaiText: mismatched,
      speakerGender: 'male',
      relationshipPreset: 'service',
      register: 'polite',
      politeParticle: 'khrap',
    })
  );
  assert.deepEqual(mismatchedResult, [
    { issue: 'maleFemaleParticle', token: 'ขอบคุณค่ะ', offset: 1 },
    {
      issue: 'mixedGenderParticles',
      token: 'ครับ',
      offset: mismatched.indexOf('ครับ'),
    },
  ]);

  const unclosedSingle = "'ไม่เป็นไรค่ะ ครับ";
  const unclosedSingleResult = auditThaiRegister(
    input({
      thaiText: unclosedSingle,
      speakerGender: 'male',
      relationshipPreset: 'service',
      register: 'polite',
      politeParticle: 'khrap',
    })
  );
  assert.deepEqual(unclosedSingleResult, [
    { issue: 'maleFemaleParticle', token: 'ไม่เป็นไรค่ะ', offset: 1 },
    {
      issue: 'mixedGenderParticles',
      token: 'ครับ',
      offset: unclosedSingle.indexOf('ครับ'),
    },
  ]);

  const maleFriend = auditThaiRegister(
    input({
      thaiText: 'ขอบคุณค่ะ',
      speakerGender: 'male',
      relationshipPreset: 'friend',
      register: 'casual',
      politeParticle: 'none',
    })
  );
  assert.deepEqual(maleFriend, [
    { issue: 'maleFemaleParticle', token: 'ขอบคุณค่ะ', offset: 0 },
  ]);
  assert.equal(
    isThaiRegisterClean(
      input({
        thaiText: 'ขอบคุณค่ะ',
        speakerGender: 'male',
        relationshipPreset: 'friend',
        register: 'casual',
        politeParticle: 'none',
      })
    ),
    false
  );

  const femalePartner = auditThaiRegister(
    input({
      thaiText: 'ขอบคุณครับ',
      speakerGender: 'female',
      relationshipPreset: 'partner',
      register: 'casual',
      politeParticle: 'none',
    })
  );
  assert.deepEqual(femalePartner, [
    { issue: 'femaleMaleParticle', token: 'ขอบคุณครับ', offset: 0 },
  ]);

  for (const preset of ['friend', 'partner'] as const) {
    assert.deepEqual(
      auditThaiRegister(
        input({
          thaiText: 'มากินข้าวด้วยกันจ๊ะ',
          speakerGender: 'male',
          relationshipPreset: preset,
          register: 'casual',
          politeParticle: 'none',
        })
      ),
      []
    );
  }

  assert.deepEqual(
    auditThaiRegister(
      input({
        thaiText: 'ขอบคุณค่ะ',
        speakerGender: 'neutral',
        relationshipPreset: 'friend',
        register: 'casual',
        politeParticle: 'khrap',
      })
    ),
    [{ issue: 'politeParticleMismatch', token: 'ขอบคุณค่ะ', offset: 0 }]
  );
  assert.deepEqual(
    auditThaiRegister(
      input({
        thaiText: 'ขอบคุณครับ',
        speakerGender: 'neutral',
        relationshipPreset: 'partner',
        register: 'casual',
        politeParticle: 'kha',
      })
    ),
    [{ issue: 'politeParticleMismatch', token: 'ขอบคุณครับ', offset: 0 }]
  );
  assert.deepEqual(
    auditThaiRegister(
      input({
        thaiText: 'ขอบคุณค่ะ',
        speakerGender: 'neutral',
        relationshipPreset: 'friend',
        register: 'casual',
        politeParticle: 'none',
      })
    ),
    []
  );
  assert.deepEqual(
    auditThaiRegister(
      input({
        thaiText: 'ขอบคุณครับ',
        speakerGender: 'neutral',
        relationshipPreset: 'friend',
        register: 'casual',
        politeParticle: 'khrap',
      })
    ),
    []
  );
  assert.deepEqual(
    auditThaiRegister(
      input({
        thaiText: '   ',
        speakerGender: 'male',
        relationshipPreset: 'service',
        register: 'polite',
        politeParticle: 'khrap',
      })
    ),
    []
  );
  assert.equal(
    isThaiRegisterClean(
      input({
        thaiText: '   ',
        speakerGender: 'male',
        relationshipPreset: 'service',
        register: 'polite',
        politeParticle: 'khrap',
      })
    ),
    true
  );
});
