import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeAsrScore,
  computeChrF,
  detectFinnishLeakageInEstonian,
  detectThaiGenderParticleMismatch,
  isRequiredScriptOk,
  referenceSimilarity,
  scoreDeterministic,
} from './scorers.ts';
import { detectEstonianMetaPhrase } from '../../server/shared/utils/translationGuardrail.ts';
import {
  containsNormalizedTerm,
  levenshteinDistance,
  normalizeExact,
  normalizeMatchText,
  normalizeWhitespace,
  splitCharacters,
  tokenizeWords,
} from './normalize.ts';
import { makeResolvedCase } from './testSupport.ts';

test('computeChrF returns 1 for identical text, 0 when one side is empty, and ranks closer translations higher', () => {
  assert.equal(computeChrF('สวัสดีครับ', 'สวัสดีครับ'), 1);
  assert.equal(computeChrF('hello', 'hello'), 1);
  assert.equal(computeChrF('', ''), 1);
  assert.equal(computeChrF('hello', ''), 0);
  assert.equal(computeChrF('', 'hello'), 0);
  const close = computeChrF('อร่อยมากเลยนะ', 'อร่อยมากนะ');
  const far = computeChrF('รถไฟออกตอนเช้า', 'อร่อยมากนะ');
  assert.ok(close > far, `expected ${close} > ${far}`);
  assert.ok(close > 0 && close < 1);
});

test('normalized term matching respects Latin/digit boundaries while allowing Thai substrings and Thai digits', () => {
  const haystack = normalizeMatchText('The total is 500 baht.');
  assert.equal(containsNormalizedTerm(haystack, normalizeMatchText('500')), true);
  assert.equal(
    containsNormalizedTerm(normalizeMatchText('The total is 1500 baht.'), '500'),
    false
  );
  assert.equal(
    containsNormalizedTerm(normalizeMatchText('start now'), 'art'),
    false
  );
  assert.equal(
    containsNormalizedTerm(normalizeMatchText('start now'), 'start'),
    true
  );
  const thai = normalizeMatchText('สวัสดีครับวันนี้');
  assert.equal(containsNormalizedTerm(thai, normalizeMatchText('สวัสดี')), true);
  // Thai digits normalize to ASCII digits.
  assert.equal(
    containsNormalizedTerm(normalizeMatchText('ราคา ๕๐๐ บาท'), '500'),
    true
  );
  assert.equal(normalizeExact('  Hello,   World! '), 'hello world');
});

test('tokenizeWords handles Thai without spaces and falls back cleanly', () => {
  const thaiTokens = tokenizeWords('อยากกินข้าว', 'th');
  assert.ok(thaiTokens.length >= 2);
  const enTokens = tokenizeWords('Hello there, friend!', 'en');
  assert.deepEqual(enTokens, ['hello', 'there', 'friend']);
});

test('scoreDeterministic passes a clean translation with terms, glossary, and correct script', () => {
  const evalCase = makeResolvedCase({
    sourceText: 'Send me the location on LINE.',
    references: ['ส่งโลเคชั่นมาใน LINE หน่อยได้ไหม'],
    targetLang: 'th',
    requiredTerms: ['LINE'],
    forbiddenTerms: ['โทร'],
    partnerProfile: {
      politeParticle: 'none',
      register: 'casual',
      customGlossary: { location: 'โลเคชั่น' },
    },
  });
  const score = scoreDeterministic({
    evalCase,
    outputText: 'ส่งโลเคชั่นมาใน LINE หน่อยได้ไหม',
    status: 'translated',
  });
  assert.equal(score.guardrail.ok, true);
  assert.equal(score.statusMatched, true);
  assert.equal(score.exactReferenceMatch, true);
  assert.equal(score.chrF, 1);
  assert.deepEqual(score.requiredTerms.missing, []);
  assert.equal(score.glossaryTerms.matchedCount, 1);
  assert.deepEqual(score.forbiddenTerms.hits, []);
  assert.equal(score.scriptOk, true);
  assert.equal(score.passed, true);
});

test('scoreDeterministic flags missing required terms, forbidden hits, wrong script, and guardrail rejection', () => {
  const evalCase = makeResolvedCase({
    sourceText: 'The total is 450 baht.',
    references: ['ทั้งหมด 450 บาทนะ'],
    targetLang: 'th',
    requiredTerms: ['450'],
    forbiddenTerms: ['ฟรี'],
  });
  const missing = scoreDeterministic({
    evalCase,
    outputText: 'ทั้งหมดห้าร้อยบาทฟรีนะ',
    status: 'translated',
  });
  assert.deepEqual(missing.requiredTerms.missing, ['450']);
  assert.deepEqual(missing.forbiddenTerms.hits, ['ฟรี']);
  assert.equal(missing.passed, false);

  const wrongScript = scoreDeterministic({
    evalCase,
    outputText: '450 baht total',
    status: 'translated',
  });
  assert.equal(wrongScript.scriptOk, false);
  assert.equal(wrongScript.passed, false);

  const rejected = scoreDeterministic({
    evalCase,
    outputText: '',
    status: undefined,
    guardrailRejection: { reason: 'meta_commentary', detail: 'meta phrase' },
  });
  assert.equal(rejected.guardrail.ok, false);
  assert.equal(rejected.guardrail.reason, 'meta_commentary');
  assert.equal(rejected.passed, false);
});

test('scoreDeterministic handles noop expectations and status mismatch', () => {
  const noiseCase = makeResolvedCase({
    id: 'noise',
    sourceText: 'اثاث',
    references: [],
    expectedStatus: 'noop_noise',
    targetLang: 'th',
  });
  const silent = scoreDeterministic({
    evalCase: noiseCase,
    outputText: '',
    status: 'noop_noise',
  });
  assert.equal(silent.guardrail.ok, true);
  assert.equal(silent.statusMatched, true);
  assert.equal(silent.passed, true);

  const spurious = scoreDeterministic({
    evalCase: noiseCase,
    outputText: 'สวัสดี',
    status: 'translated',
  });
  assert.equal(spurious.statusMatched, false);

  const translatedExpected = makeResolvedCase();
  const noopOutput = scoreDeterministic({
    evalCase: translatedExpected,
    outputText: '',
    status: 'noop_noise',
  });
  assert.equal(noopOutput.statusMatched, false);
  assert.equal(noopOutput.passed, false);
});

test('isRequiredScriptOk requires target script for non-empty output', () => {
  assert.equal(isRequiredScriptOk('สวัสดี', 'th'), true);
  assert.equal(isRequiredScriptOk('hello', 'th'), false);
  assert.equal(isRequiredScriptOk('hello', 'en'), true);
  assert.equal(isRequiredScriptOk('', 'en'), false);
  assert.equal(isRequiredScriptOk('Tere õhtust', 'et'), true);
});

test('computeAsrScore computes normalized exact match, WER, and CER', () => {
  const exact = computeAsrScore({
    referenceText: 'Hello there!',
    hypothesisText: 'hello there',
    lang: 'en',
  });
  assert.equal(exact.normalizedExactMatch, true);
  assert.equal(exact.wer, 0);
  assert.equal(exact.cer, 0);

  const wrong = computeAsrScore({
    referenceText: 'Hello there',
    hypothesisText: 'Hello chair',
    lang: 'en',
  });
  assert.equal(wrong.normalizedExactMatch, false);
  assert.ok(wrong.wer !== null && wrong.wer > 0 && wrong.wer <= 1);
  assert.ok(wrong.cer !== null && wrong.cer > 0);

  const thai = computeAsrScore({
    referenceText: 'สวัสดีครับ',
    hypothesisText: 'สวัสดีคับ',
    lang: 'th',
  });
  assert.equal(thai.normalizedExactMatch, false);
  assert.ok(thai.wer !== null && thai.wer > 0);
  assert.ok(thai.cer !== null && thai.cer > 0 && thai.cer < 1);
});

test('normalized term matching rejects partial Estonian diacritic words but matches full words', () => {
  assert.equal(
    containsNormalizedTerm(normalizeMatchText('Pärnu'), normalizeMatchText('rnu')),
    false
  );
  assert.equal(
    containsNormalizedTerm(normalizeMatchText('läheb'), normalizeMatchText('heb')),
    false
  );
  assert.equal(
    containsNormalizedTerm(normalizeMatchText('Tõrva'), normalizeMatchText('Tõ')),
    false
  );
  assert.equal(
    containsNormalizedTerm(normalizeMatchText('Möldri'), normalizeMatchText('öldri')),
    false
  );
  assert.equal(
    containsNormalizedTerm(normalizeMatchText('Türi'), normalizeMatchText('üri')),
    false
  );
  assert.equal(
    containsNormalizedTerm(
      normalizeMatchText('Homme sõidame Pärnu kaudu Võrru.'),
      normalizeMatchText('Pärnu')
    ),
    true
  );
});

test('detectThaiGenderParticleMismatch and detectEstonianMetaPhrase are precise', () => {
  assert.deepEqual(detectThaiGenderParticleMismatch('คะแนนเท่าไหร่', 'male'), []);
  assert.deepEqual(detectThaiGenderParticleMismatch('ขอบคุณค่ะ', 'male'), ['ค่ะ']);
  assert.deepEqual(detectThaiGenderParticleMismatch('ขอบคุณครับ', 'female'), ['ครับ']);
  assert.deepEqual(detectThaiGenderParticleMismatch('ขอบคุณค่ะ', 'neutral'), []);

  assert.equal(
    detectEstonianMetaPhrase({
      sourceText: 'Thank you.',
      outputText: 'Aitäh!',
      targetLang: 'et',
    }),
    null
  );
  assert.equal(
    detectEstonianMetaPhrase({
      sourceText: 'สวัสดีครับ',
      outputText: 'Tõlge: Tere hommikust!',
      targetLang: 'et',
    }),
    'tõlge:'
  );
  assert.equal(
    detectEstonianMetaPhrase({
      sourceText: 'Hello',
      outputText: 'See sõna tähendab tervitust.',
      targetLang: 'et',
    }),
    'see sõna tähendab'
  );
  assert.equal(
    detectEstonianMetaPhrase({
      sourceText: 'What does this word mean?',
      outputText: 'Mida see sõna tähendab?',
      targetLang: 'et',
    }),
    null
  );
});

test('scoreDeterministic flags gender particle mismatch and Estonian meta phrase', () => {
  const maleCase = makeResolvedCase({
    sourceText: 'Thank you.',
    references: ['ขอบคุณครับ'],
    targetLang: 'th',
    speakerGender: 'male',
    forbiddenTerms: [],
  });
  const wrong = scoreDeterministic({
    evalCase: maleCase,
    outputText: 'ขอบคุณค่ะ',
    status: 'translated',
  });
  assert.equal(wrong.genderParticle.ok, false);
  assert.equal(wrong.genderParticle.expected, 'male');
  assert.ok(wrong.genderParticle.found.includes('ค่ะ'));
  assert.equal(wrong.passed, false);

  const meta = scoreDeterministic({
    evalCase: maleCase,
    outputText: 'Tõlge: Tere!',
    status: 'translated',
  });
  assert.equal(meta.metaPhrase.ok, false);
  assert.deepEqual(meta.metaPhrase.hits, ['tõlge:']);
  assert.equal(meta.passed, false);

  for (const ordinary of [
    'Mida see tähendab?',
    'See tähendab, et homme sajab vihma.',
    'Kas sa räägid eesti keeles?',
  ]) {
    const clean = detectEstonianMetaPhrase({
      sourceText: 'หมายความว่าอะไร',
      outputText: ordinary,
      targetLang: 'et',
    });
    assert.equal(clean, null, `ordinary Estonian flagged: ${ordinary}`);
  }
});

test('detectFinnishLeakageInEstonian flags unambiguous Finnish-only tokens absent from source', () => {
  assert.deepEqual(
    detectFinnishLeakageInEstonian('Minä en ole täällä.', 'Ma ei ole siin.'),
    ['minä', 'en ole']
  );
  assert.deepEqual(
    detectFinnishLeakageInEstonian('Kyllä kiitos, hyvä.', 'Jah, aitäh, hea.'),
    ['kyllä', 'hyvä', 'kiitos']
  );
  assert.deepEqual(
    detectFinnishLeakageInEstonian('Tämä on sinä anteeksi.', 'See on sinu vabandus.'),
    ['sinä', 'tämä', 'anteeksi']
  );
  assert.deepEqual(
    detectFinnishLeakageInEstonian('Tere hommikust!', 'สวัสดีครับ', 'et'),
    []
  );
  // Tokens echoed verbatim from the source are not treated as leakage.
  assert.deepEqual(
    detectFinnishLeakageInEstonian('Kiitos, aitäh!', 'Kiitos!', 'et'),
    []
  );
  // Non-Estonian targets never report Finnish leakage.
  assert.deepEqual(
    detectFinnishLeakageInEstonian('Minä olen.', 'I am.', 'th'),
    []
  );
});

test('scoreDeterministic fails Estonian output containing Finnish leakage', () => {
  const etCase = makeResolvedCase({
    id: 'et-finnish-leak',
    sourceLang: 'th',
    sourceText: 'สวัสดีครับ',
    references: ['Tere!'],
    targetLang: 'et',
    partnerLanguage: 'et',
    tone: 'casual',
    speakerGender: 'male',
  });
  const leaked = scoreDeterministic({
    evalCase: etCase,
    outputText: 'Minä olen täällä.',
    status: 'translated',
  });
  assert.equal(leaked.finnishLeakage.ok, false);
  assert.deepEqual(leaked.finnishLeakage.hits, ['minä']);
  assert.equal(leaked.passed, false);

  const clean = scoreDeterministic({
    evalCase: etCase,
    outputText: 'Tere!',
    status: 'translated',
  });
  assert.equal(clean.finnishLeakage.ok, true);
  assert.deepEqual(clean.finnishLeakage.hits, []);
  assert.equal(clean.passed, true);

  const thaiCase = makeResolvedCase({
    id: 'th-clean',
    sourceLang: 'th',
    sourceText: 'สวัสดีครับ',
    references: ['Hello.'],
    targetLang: 'en',
  });
  const english = scoreDeterministic({
    evalCase: thaiCase,
    outputText: 'Minä olen.',
    status: 'translated',
  });
  assert.equal(english.finnishLeakage.ok, true);
});

test('scoreDeterministic rejects SEA third-language scripts and wrong target scripts', () => {
  const thaiTarget = makeResolvedCase({
    id: 'sea-script-th-target',
    sourceLang: 'en',
    sourceText: 'Good morning, did you sleep well?',
    references: ['อรุณสวัสดิ์นะ'],
    targetLang: 'th',
    speakerGender: 'female',
  });
  for (const foreign of ['ສະບາຍດີ', 'សួស្តី', 'မင်္ဂလာပါ', 'བོད་སྐད', 'Xin chào bạn']) {
    const leaked = scoreDeterministic({
      evalCase: thaiTarget,
      outputText: foreign,
      status: 'translated',
    });
    assert.equal(leaked.scriptOk, false, `SEA script must fail Thai target: ${foreign}`);
    assert.equal(leaked.passed, false, `SEA script must not pass scoring: ${foreign}`);
  }

  const englishTarget = makeResolvedCase({
    id: 'wrong-script-en-target',
    sourceLang: 'th',
    sourceText: 'สวัสดีครับ',
    references: ['Hello.'],
    targetLang: 'en',
    partnerLanguage: 'en',
    speakerGender: 'male',
  });
  const thaiForEnglish = scoreDeterministic({
    evalCase: englishTarget,
    outputText: 'สวัสดีครับ',
    status: 'translated',
  });
  assert.equal(thaiForEnglish.scriptOk, false);
  assert.equal(thaiForEnglish.passed, false);
  assert.equal(
    scoreDeterministic({ evalCase: englishTarget, outputText: 'Hello.', status: 'translated' }).passed,
    true
  );

  const estonianTarget = makeResolvedCase({
    id: 'wrong-script-et-target',
    sourceLang: 'th',
    sourceText: 'สวัสดีครับ',
    references: ['Tere!'],
    targetLang: 'et',
    partnerLanguage: 'et',
    speakerGender: 'male',
  });
  const thaiForEstonian = scoreDeterministic({
    evalCase: estonianTarget,
    outputText: 'สวัสดีครับ',
    status: 'translated',
  });
  assert.equal(thaiForEstonian.scriptOk, false);
  assert.equal(thaiForEstonian.passed, false);
  assert.equal(
    scoreDeterministic({ evalCase: estonianTarget, outputText: 'Tere!', status: 'translated' }).passed,
    true
  );
});

test('scoreDeterministic rejects Thai gender-particle mismatch and Finnish leakage in TH->ET output', () => {
  const maleCase = makeResolvedCase({
    id: 'gender-male',
    sourceText: 'Thank you.',
    references: ['ขอบคุณครับ'],
    targetLang: 'th',
    speakerGender: 'male',
  });
  for (const wrongParticle of ['ขอบคุณค่ะ', 'ขอบคุณคะ']) {
    const scored = scoreDeterministic({
      evalCase: maleCase,
      outputText: wrongParticle,
      status: 'translated',
    });
    assert.equal(scored.genderParticle.ok, false, wrongParticle);
    assert.equal(scored.genderParticle.expected, 'male');
    assert.equal(scored.passed, false);
  }
  const maleClean = scoreDeterministic({
    evalCase: maleCase,
    outputText: 'ขอบคุณครับ',
    status: 'translated',
  });
  assert.equal(maleClean.genderParticle.ok, true);
  assert.equal(maleClean.passed, true);

  const femaleCase = makeResolvedCase({
    id: 'gender-female',
    sourceText: 'Thank you.',
    references: ['ขอบคุณค่ะ'],
    targetLang: 'th',
    speakerGender: 'female',
  });
  const wrongFemale = scoreDeterministic({
    evalCase: femaleCase,
    outputText: 'ขอบคุณครับ',
    status: 'translated',
  });
  assert.equal(wrongFemale.genderParticle.ok, false);
  assert.deepEqual(wrongFemale.genderParticle.found, ['ครับ']);
  assert.equal(wrongFemale.passed, false);

  const etCase = makeResolvedCase({
    id: 'finnish-leak-negative',
    sourceLang: 'th',
    sourceText: 'สวัสดีครับ',
    references: ['Tere!'],
    targetLang: 'et',
    partnerLanguage: 'et',
    speakerGender: 'male',
  });
  for (const leaked of ['Minä en ole täällä.', 'Kyllä kiitos.', 'Anteeksi, tuo on hyvä.']) {
    const scored = scoreDeterministic({
      evalCase: etCase,
      outputText: leaked,
      status: 'translated',
    });
    assert.equal(scored.finnishLeakage.ok, false, leaked);
    assert.ok(scored.finnishLeakage.hits.length > 0, leaked);
    assert.equal(scored.passed, false, leaked);
  }
  const cleanEt = scoreDeterministic({
    evalCase: etCase,
    outputText: 'Tere!',
    status: 'translated',
  });
  assert.equal(cleanEt.finnishLeakage.ok, true);
  assert.equal(cleanEt.passed, true);
});

test('referenceSimilarity handles empty inputs, exact matches, and best-of-many scoring', () => {
  assert.deepEqual(referenceSimilarity('   ', ['hello']), {
    exactMatch: false,
    chrF: 0,
  });
  assert.deepEqual(referenceSimilarity('hello', []), {
    exactMatch: false,
    chrF: 0,
  });
  const punctuationExact = referenceSimilarity('Hello!', ['hello', 'other']);
  assert.equal(punctuationExact.exactMatch, true);
  assert.ok(punctuationExact.chrF > 0 && punctuationExact.chrF < 1);
  assert.deepEqual(referenceSimilarity('hello', ['hello']), {
    exactMatch: true,
    chrF: 1,
  });
  const exactSecond = referenceSimilarity('อร่อยมากนะ', [
    'รถไฟออกตอนเช้า',
    'อร่อยมากนะ',
  ]);
  assert.equal(exactSecond.exactMatch, true);
  assert.equal(exactSecond.chrF, 1);
  const partial = referenceSimilarity('อร่อยมากนะ', [
    'รถไฟออกตอนเช้า',
    'อร่อยมากเลยนะ',
  ]);
  assert.equal(partial.exactMatch, false);
  const expected = Math.max(
    computeChrF('อร่อยมากนะ', 'รถไฟออกตอนเช้า'),
    computeChrF('อร่อยมากนะ', 'อร่อยมากเลยนะ')
  );
  assert.ok(Math.abs(partial.chrF - expected) < 1e-12);
  assert.ok(partial.chrF > 0 && partial.chrF < 1);
});

test('computeChrF supports custom order/beta and clamps fractional order', () => {
  for (const order of [0, -4, 1, 2.9, 6]) {
    assert.equal(computeChrF('abcdef', 'abcdef', { order }), 1);
    assert.equal(computeChrF('abcdef', 'abcdef', { order, beta: 3 }), 1);
  }
  const shortDefault = computeChrF('ab', 'abcdef', { order: 6 });
  const shortOrder1 = computeChrF('ab', 'abcdef', { order: 1 });
  assert.ok(shortDefault > 0 && shortDefault < 1);
  assert.ok(shortOrder1 > 0 && shortOrder1 <= 1);
  const betaLow = computeChrF('abc', 'abcdef', { beta: 0.5 });
  const betaHigh = computeChrF('abc', 'abcdef', { beta: 4 });
  assert.ok(betaLow > betaHigh, `${betaLow} should exceed ${betaHigh}`);
  const betaZero = computeChrF('abc', 'abcdef', { beta: 0 });
  assert.ok(Number.isFinite(betaZero) && betaZero > 0 && betaZero <= 1);
  assert.equal(
    computeChrF('abc', 'abcdef', { beta: 2 }),
    computeChrF('abc', 'abcdef')
  );
});

test('computeAsrScore handles empty references/hypotheses with null vs zero semantics', () => {
  assert.deepEqual(
    computeAsrScore({ referenceText: '', hypothesisText: '', lang: 'en' }),
    {
      referenceText: '',
      hypothesisText: '',
      normalizedExactMatch: false,
      wer: 0,
      cer: 0,
    }
  );
  const punctuationOnly = computeAsrScore({
    referenceText: ' ...!? ',
    hypothesisText: '   ',
    lang: 'th',
  });
  assert.equal(punctuationOnly.normalizedExactMatch, false);
  assert.equal(punctuationOnly.wer, 0);
  assert.equal(punctuationOnly.cer, 0);

  const unexpected = computeAsrScore({
    referenceText: '   ',
    hypothesisText: 'Hello',
    lang: 'en',
  });
  assert.equal(unexpected.normalizedExactMatch, false);
  assert.equal(unexpected.wer, null);
  assert.equal(unexpected.cer, null);

  const missing = computeAsrScore({
    referenceText: 'Hello there',
    hypothesisText: '',
    lang: 'en',
  });
  assert.equal(missing.normalizedExactMatch, false);
  assert.equal(missing.wer, 1);
  assert.equal(missing.cer, 1);
});

test('scoreDeterministic trims/dedupes glossary values and picks best multiple reference', () => {
  const evalCase = makeResolvedCase({
    id: 'glossary-dedupe',
    sourceText: 'Send this to mom and dad',
    references: ['ส่งถึงแม่และพ่อ', 'อร่อยมากนะ'],
    targetLang: 'th',
    partnerProfile: {
      politeParticle: 'none',
      register: 'casual',
      customGlossary: {
        a: ' แม่ ',
        b: 'แม่',
        c: '   ',
        d: ' พ่อ ',
        e: 'พ่อ',
        empty: '',
      },
    },
  });
  const full = scoreDeterministic({
    evalCase,
    outputText: 'ส่งถึงแม่และพ่อ',
    status: 'translated',
  });
  assert.equal(full.glossaryTerms.total, 2);
  assert.equal(full.glossaryTerms.matchedCount, 2);
  assert.deepEqual(full.glossaryTerms.missing, []);
  assert.equal(full.exactReferenceMatch, true);
  assert.equal(full.chrF, 1);

  const missingDad = scoreDeterministic({
    evalCase,
    outputText: 'ส่งถึงแม่',
    status: 'translated',
  });
  assert.equal(missingDad.glossaryTerms.total, 2);
  assert.equal(missingDad.glossaryTerms.matchedCount, 1);
  assert.deepEqual(missingDad.glossaryTerms.missing, ['พ่อ']);

  const nearSecond = scoreDeterministic({
    evalCase,
    outputText: 'อร่อยมากเลยนะ',
    status: 'translated',
  });
  assert.equal(nearSecond.exactReferenceMatch, false);
  const expectedChrF = Math.max(
    computeChrF('อร่อยมากเลยนะ', 'ส่งถึงแม่และพ่อ'),
    computeChrF('อร่อยมากเลยนะ', 'อร่อยมากนะ')
  );
  assert.ok(Math.abs(nearSecond.chrF - expectedChrF) < 1e-12);
  assert.ok(nearSecond.chrF > 0 && nearSecond.chrF < 1);

  const noop = makeResolvedCase({
    id: 'noop-empty-refs',
    expectedStatus: 'noop_same_language',
    references: [],
  });
  const noopScore = scoreDeterministic({
    evalCase: noop,
    outputText: '',
    status: 'noop_same_language',
  });
  assert.equal(noopScore.exactReferenceMatch, true);
  assert.equal(noopScore.chrF, 1);
});

test('normalize helpers handle overlapping boundaries, Estonian diacritics, empty tokenization, and Levenshtein edges', () => {
  assert.equal(normalizeWhitespace(' \u200B ๕๐๐\t\n '), '500');
  assert.equal(normalizeWhitespace('  A\u00A0B  '), 'A B');
  assert.equal(normalizeExact('  Hello,   WORLD! '), 'hello world');

  assert.equal(containsNormalizedTerm('500500', '500'), false);
  assert.equal(containsNormalizedTerm('a500b', '500'), false);
  assert.equal(
    containsNormalizedTerm(normalizeMatchText('a 500 b'), normalizeMatchText('500')),
    true
  );
  assert.equal(containsNormalizedTerm('', 'a'), false);
  assert.equal(containsNormalizedTerm('abc', ''), false);
  assert.equal(containsNormalizedTerm('กกก', 'กก'), true);
  assert.equal(
    containsNormalizedTerm(normalizeMatchText('Pärnu'), normalizeMatchText('ärn')),
    false
  );

  assert.deepEqual(tokenizeWords('', 'en'), []);
  assert.deepEqual(tokenizeWords('   ...!? ', 'th'), []);
  assert.deepEqual(tokenizeWords('Tere hommikust!', 'et'), ['tere', 'hommikust']);
  const intl = Intl as unknown as { Segmenter: typeof Intl.Segmenter };
  const originalSegmenter = intl.Segmenter;
  try {
    intl.Segmenter = class {
      constructor() {
        throw new Error('segmenter unavailable');
      }
    } as unknown as typeof Intl.Segmenter;
    assert.deepEqual(tokenizeWords('Hello  World!', 'en'), ['hello', 'world']);
  } finally {
    intl.Segmenter = originalSegmenter;
  }

  assert.equal(levenshteinDistance([], []), 0);
  assert.equal(levenshteinDistance([], ['a', 'b']), 2);
  assert.equal(levenshteinDistance(['a', 'b'], []), 2);
  assert.equal(
    levenshteinDistance(Array.from('😀a'), Array.from('😀b')),
    1
  );
  assert.deepEqual(splitCharacters('  A b!  '), ['a', 'b']);
  assert.deepEqual(splitCharacters('😀A'), ['a']);
});

