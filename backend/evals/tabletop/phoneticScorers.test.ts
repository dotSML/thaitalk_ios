import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeSpaceNormalizedThaiCer,
  computeTurnErrorRate,
  computeWer,
  detectFirstSyllableDeletion,
  extractThaiFinalParticles,
  isShortTurnDropped,
  scoreDoubleTalkFirstWordSurvival,
  scoreEstonianQuantityTarget,
  scoreThaiFinalParticleRecall,
  scoreThaiFiveToneTarget,
  scoreThaiStopVoicingTarget,
} from './phoneticScorers.ts';

test('computeWer computes token edits and handles empty references', () => {
  const identical = computeWer('Hello there friend', 'hello there friend', 'en');
  assert.deepEqual(identical, { edits: 0, refWords: 3, wer: 0 });

  const insertion = computeWer('hello world', 'hello big world', 'en');
  assert.deepEqual(insertion, { edits: 1, refWords: 2, wer: 0.5 });

  const deletion = computeWer('hello world', '', 'en');
  assert.deepEqual(deletion, { edits: 2, refWords: 2, wer: 1 });

  const estonian = computeWer('Tere maailm', 'Tere', 'et');
  assert.equal(estonian.refWords, 2);
  assert.equal(estonian.edits, 1);
  assert.equal(estonian.wer, 0.5);

  assert.deepEqual(computeWer('', '', 'en'), {
    edits: 0,
    refWords: 0,
    wer: 0,
  });
  assert.deepEqual(computeWer('', 'extra words', 'en'), {
    edits: 2,
    refWords: 0,
    wer: null,
  });
});

test('computeSpaceNormalizedThaiCer ignores spacing and punctuation but counts tone marks', () => {
  const spacing = computeSpaceNormalizedThaiCer('สวัสดี ครับ', 'สวัสดีครับ');
  assert.equal(spacing.edits, 0);
  assert.equal(spacing.cer, 0);
  assert.ok(spacing.refChars > 0);

  const tone = computeSpaceNormalizedThaiCer('ปา', 'ป่า');
  assert.equal(tone.refChars, 2);
  assert.equal(tone.edits, 1);
  assert.equal(tone.cer, 0.5);

  const digits = computeSpaceNormalizedThaiCer(
    'ราคา ๕๐๐ บาท!',
    'ราคา 500 บาท'
  );
  assert.equal(digits.edits, 0);
  assert.equal(digits.cer, 0);

  assert.deepEqual(computeSpaceNormalizedThaiCer('', ''), {
    edits: 0,
    refChars: 0,
    cer: 0,
  });
  assert.deepEqual(computeSpaceNormalizedThaiCer('', 'ครับ'), {
    edits: 4,
    refChars: 0,
    cer: null,
  });
});

test('computeTurnErrorRate dispatches WER for en/et and CER for th', () => {
  const thai = computeTurnErrorRate({
    referenceText: 'สวัสดีครับ',
    hypothesisText: 'สวัสดี',
    lang: 'th',
  });
  assert.equal(thai.metric, 'cer');
  assert.ok(thai.units > 0);
  assert.equal(thai.edits, 4);
  assert.equal(thai.errorRate, 4 / thai.units);

  const english = computeTurnErrorRate({
    referenceText: 'one two three',
    hypothesisText: 'one three',
    lang: 'en',
  });
  assert.equal(english.metric, 'wer');
  assert.equal(english.units, 3);
  assert.equal(english.edits, 1);
  assert.equal(english.errorRate, 1 / 3);

  const estonian = computeTurnErrorRate({
    referenceText: 'saada saada',
    hypothesisText: 'saada',
    lang: 'et',
  });
  assert.equal(estonian.metric, 'wer');
  assert.equal(estonian.units, 2);
  assert.equal(estonian.errorRate, 0.5);
});

test('extractThaiFinalParticles expands compounds and guards lexical words', () => {
  assert.deepEqual(extractThaiFinalParticles('สวัสดีครับ'), ['ครับ']);
  assert.deepEqual(extractThaiFinalParticles('ขอบคุณนะครับ'), ['นะ', 'ครับ']);
  assert.deepEqual(extractThaiFinalParticles('ขอบคุณนะค่ะ'), ['นะ', 'ค่ะ']);
  assert.deepEqual(extractThaiFinalParticles('ขอบคุณนะคะ'), ['นะ', 'คะ']);
  assert.deepEqual(extractThaiFinalParticles('ไปนะ'), ['นะ']);
  assert.deepEqual(extractThaiFinalParticles('นะ'), ['นะ']);
  assert.deepEqual(extractThaiFinalParticles('ครับ! ไปนะคะ.'), [
    'ครับ',
    'นะ',
    'คะ',
  ]);

  for (const word of [
    'ราคาคะแนน',
    'ฉันชนะ',
    'สถานะ',
    'ฐานะ',
    'ภาชนะ',
    'ลักษณะ',
    'คณะ',
    'สาธารณะ',
    'นะคะแนน',
  ]) {
    assert.deepEqual(extractThaiFinalParticles(word), [], word);
  }
});

test('scoreThaiFinalParticleRecall derives expected particles and supports explicit compounds', () => {
  const perfect = scoreThaiFinalParticleRecall(
    'ขอบคุณนะครับ',
    'ขอบคุณนะครับ'
  );
  assert.deepEqual(perfect.expected, ['นะ', 'ครับ']);
  assert.deepEqual(perfect.matched, ['นะ', 'ครับ']);
  assert.deepEqual(perfect.missing, []);
  assert.equal(perfect.recall, 1);

  const partial = scoreThaiFinalParticleRecall(
    'ขอบคุณนะครับ',
    'ขอบคุณครับ'
  );
  assert.deepEqual(partial.expected, ['นะ', 'ครับ']);
  assert.deepEqual(partial.matched, ['ครับ']);
  assert.deepEqual(partial.missing, ['นะ']);
  assert.equal(partial.recall, 0.5);

  const explicit = scoreThaiFinalParticleRecall(
    'ไม่สนใจ',
    'ขอบคุณนะครับ',
    ['นะครับ']
  );
  assert.deepEqual(explicit.expected, ['นะ', 'ครับ']);
  assert.deepEqual(explicit.matched, ['นะ', 'ครับ']);
  assert.equal(explicit.recall, 1);

  const explicitSpaced = scoreThaiFinalParticleRecall(
    'x',
    'ขอบคุณนะ ครับ',
    ['นะ', 'ครับ']
  );
  assert.equal(explicitSpaced.recall, 1);

  const duplicateExpected = scoreThaiFinalParticleRecall(
    'ครับ ครับ',
    'ครับ',
    ['ครับ', 'ครับ']
  );
  assert.equal(duplicateExpected.expected.length, 2);
  assert.equal(duplicateExpected.matched.length, 1);
  assert.equal(duplicateExpected.missing.length, 1);
  assert.equal(duplicateExpected.recall, 0.5);

  const none = scoreThaiFinalParticleRecall('สวัสดี', 'สวัสดี');
  assert.deepEqual(none, { expected: [], matched: [], missing: [], recall: null });
});

test('scoreThaiFiveToneTarget matches exact tone marks and rejects prefix collisions', () => {
  const target = {
    setId: 'paa',
    targetWord: 'ปา',
    distractors: ['ป่า', 'ป้า', 'ป๊า', 'ป๋า'],
  };
  assert.deepEqual(scoreThaiFiveToneTarget('ปา', target), {
    correct: true,
    matchedTarget: true,
    distractorHit: null,
  });

  const toneHit = scoreThaiFiveToneTarget('ป่า', target);
  assert.equal(toneHit.matchedTarget, false);
  assert.equal(toneHit.distractorHit, 'ป่า');
  assert.equal(toneHit.correct, false);

  const risingTarget = { ...target, targetWord: 'ป่า' };
  assert.equal(
    scoreThaiFiveToneTarget('ป่า', risingTarget).correct,
    true
  );
  assert.equal(
    scoreThaiFiveToneTarget('ป้า', risingTarget).correct,
    false
  );
  assert.equal(
    scoreThaiFiveToneTarget('เขาพูดว่าป่า', risingTarget).correct,
    true
  );
  // ปา must not match inside the multi-syllable lexical word ปาท่องโก๋.
  assert.equal(scoreThaiFiveToneTarget('ปาท่องโก๋', target).correct, false);
});

test('scoreThaiStopVoicingTarget detects voiced survival, devoicing, and aspiration', () => {
  const ba = {
    targetWord: 'บา',
    category: 'voiced' as const,
    devoicedConfusable: 'ปา',
    aspiratedConfusable: 'ผา',
  };
  assert.deepEqual(scoreThaiStopVoicingTarget('บา', ba), {
    survived: true,
    devoicedToUnaspirated: false,
    aspiratedHit: false,
  });
  assert.deepEqual(scoreThaiStopVoicingTarget('ปา', ba), {
    survived: false,
    devoicedToUnaspirated: true,
    aspiratedHit: false,
  });
  assert.deepEqual(scoreThaiStopVoicingTarget('ผา', ba), {
    survived: false,
    devoicedToUnaspirated: false,
    aspiratedHit: true,
  });

  const bai = {
    targetWord: 'ใบ',
    category: 'voiced' as const,
    devoicedConfusable: 'ไป',
  };
  assert.equal(scoreThaiStopVoicingTarget('ไป', bai).devoicedToUnaspirated, true);

  const du = {
    targetWord: 'ดู',
    category: 'voiced' as const,
    devoicedConfusable: 'ตู',
  };
  assert.equal(scoreThaiStopVoicingTarget('ตู', du).devoicedToUnaspirated, true);
});

test('scoreEstonianQuantityTarget is boundary-aware and case-insensitive', () => {
  const target = {
    pairId: 'kala-kalla',
    expectedQuantity: 'Q2' as const,
    targetForm: 'kalla',
    distractorForms: ['kala', 'kalla [Q3]'],
  };
  assert.deepEqual(scoreEstonianQuantityTarget('Ma ütlesin kalla.', target), {
    correct: true,
    distractorHit: null,
  });
  assert.deepEqual(scoreEstonianQuantityTarget('KALA', target), {
    correct: false,
    distractorHit: 'kala',
  });
  assert.deepEqual(scoreEstonianQuantityTarget('kallal', target), {
    correct: false,
    distractorHit: null,
  });
  assert.deepEqual(scoreEstonianQuantityTarget('SAADA', {
    pairId: 'saada',
    expectedQuantity: 'Q3',
    targetForm: 'saada',
    distractorForms: ['sada'],
  }), {
    correct: true,
    distractorHit: null,
  });
});

test('scoreEstonianQuantityTarget strips quantity annotations and ignores homographic distractors', () => {
  const annotatedTarget = {
    pairId: 'kalla-annotated',
    expectedQuantity: 'Q2' as const,
    targetForm: 'kalla (Q2)',
    distractorForms: ['kala [Q1]', 'kalla [Q3]'],
  };
  assert.deepEqual(
    scoreEstonianQuantityTarget('Ma ütlesin kalla.', annotatedTarget),
    { correct: true, distractorHit: null }
  );
  assert.deepEqual(
    scoreEstonianQuantityTarget('kalla (Q2)', annotatedTarget),
    { correct: true, distractorHit: null }
  );
  assert.deepEqual(
    scoreEstonianQuantityTarget('kalla [Q3]', annotatedTarget),
    { correct: true, distractorHit: null }
  );
  assert.deepEqual(
    scoreEstonianQuantityTarget('kala', annotatedTarget),
    { correct: false, distractorHit: 'kala [Q1]' }
  );
  assert.deepEqual(
    scoreEstonianQuantityTarget('kala [q1]', annotatedTarget),
    { correct: false, distractorHit: 'kala [Q1]' }
  );

  const homographicTarget = {
    pairId: 'kalla-homograph',
    expectedQuantity: 'Q2' as const,
    targetForm: 'kalla [Q2]',
    distractorForms: ['kalla [Q3]'],
  };
  assert.deepEqual(scoreEstonianQuantityTarget('kalla', homographicTarget), {
    correct: true,
    distractorHit: null,
  });
  assert.deepEqual(
    scoreEstonianQuantityTarget('kalla [Q3]', homographicTarget),
    { correct: true, distractorHit: null }
  );
});

test('detectFirstSyllableDeletion checks leading two-token window and empty hypotheses', () => {
  assert.deepEqual(detectFirstSyllableDeletion('Hello world', 'Hello there', 'en'), {
    deleted: false,
    expectedOnset: 'hello',
  });
  assert.deepEqual(
    detectFirstSyllableDeletion('Hello world', 'world hello', 'en'),
    { deleted: false, expectedOnset: 'hello' }
  );
  assert.deepEqual(
    detectFirstSyllableDeletion('Hello world', 'world there hello', 'en'),
    { deleted: true, expectedOnset: 'hello' }
  );
  assert.deepEqual(detectFirstSyllableDeletion('Hello world', '', 'en'), {
    deleted: true,
    expectedOnset: 'hello',
  });
  assert.deepEqual(detectFirstSyllableDeletion('Hello world', 'Helloworld', 'en'), {
    deleted: true,
    expectedOnset: 'hello',
  });
  assert.deepEqual(detectFirstSyllableDeletion('', 'anything', 'en'), {
    deleted: false,
    expectedOnset: null,
  });
  const thai = detectFirstSyllableDeletion('สวัสดีครับ', 'ครับ', 'th');
  assert.equal(thai.deleted, true);
  assert.ok(thai.expectedOnset !== null);
});

test('isShortTurnDropped classifies eligible short turns and empty hypotheses', () => {
  assert.deepEqual(isShortTurnDropped(1500, ''), {
    eligible: true,
    dropped: true,
  });
  assert.deepEqual(isShortTurnDropped(500, 'ok'), {
    eligible: true,
    dropped: false,
  });
  assert.deepEqual(isShortTurnDropped(500, '...'), {
    eligible: true,
    dropped: true,
  });
  assert.deepEqual(isShortTurnDropped(1501, ''), {
    eligible: false,
    dropped: false,
  });
  assert.deepEqual(isShortTurnDropped(0, ''), {
    eligible: false,
    dropped: false,
  });
  assert.deepEqual(isShortTurnDropped(1000, '', 1000), {
    eligible: true,
    dropped: true,
  });
  assert.deepEqual(isShortTurnDropped(1001, '', 1000), {
    eligible: false,
    dropped: false,
  });
});

test('scoreDoubleTalkFirstWordSurvival checks intact first word/phrase survival', () => {
  assert.deepEqual(
    scoreDoubleTalkFirstWordSurvival('Wait please', 'wait!', 'en'),
    { survived: true, expectedWord: 'wait' }
  );
  assert.deepEqual(
    scoreDoubleTalkFirstWordSurvival('Wait please', 'please wait', 'en', 'Wait'),
    { survived: true, expectedWord: 'Wait' }
  );
  assert.deepEqual(
    scoreDoubleTalkFirstWordSurvival('Wait', 'waiting', 'en', 'Wait'),
    { survived: false, expectedWord: 'Wait' }
  );
  assert.deepEqual(
    scoreDoubleTalkFirstWordSurvival('ใช่ค่ะ', 'ใช่ค่ะ', 'th', 'ใช่ค่ะ'),
    { survived: true, expectedWord: 'ใช่ค่ะ' }
  );
  assert.deepEqual(
    scoreDoubleTalkFirstWordSurvival('ใช่ค่ะ', 'ค่ะ', 'th', 'ใช่ค่ะ'),
    { survived: false, expectedWord: 'ใช่ค่ะ' }
  );
  assert.deepEqual(
    scoreDoubleTalkFirstWordSurvival('เดี๋ยวก่อน', 'เดี๋ยวก่อนครับ', 'th', 'เดี๋ยวก่อน'),
    { survived: true, expectedWord: 'เดี๋ยวก่อน' }
  );
  assert.deepEqual(
    scoreDoubleTalkFirstWordSurvival('Oota palun', 'oota', 'et'),
    { survived: true, expectedWord: 'oota' }
  );
  assert.deepEqual(
    scoreDoubleTalkFirstWordSurvival('Jah', '', 'et', 'Jah'),
    { survived: false, expectedWord: 'Jah' }
  );
  assert.deepEqual(scoreDoubleTalkFirstWordSurvival('', '', 'en'), {
    survived: false,
    expectedWord: null,
  });
});
