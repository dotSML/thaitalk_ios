import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_ENTITY_UNCERTAIN_THRESHOLD,
  DEFAULT_LANG_TEMPERATURES,
  DEFAULT_UNCERTAIN_THRESHOLD,
  calibrateTokenConfidence,
  computeSpeakingRate,
  extractUncertainSpans,
  isEntityOrNumericText,
} from './confidenceCalibration.ts';

test('DEFAULT_LANG_TEMPERATURES and calibrateTokenConfidence apply monotonic logit temperature scaling', () => {
  assert.deepEqual(DEFAULT_LANG_TEMPERATURES, {
    th: 1.3,
    en: 1.25,
    et: 1.35,
  });
  assert.equal(DEFAULT_UNCERTAIN_THRESHOLD, 0.58);
  assert.equal(DEFAULT_ENTITY_UNCERTAIN_THRESHOLD, 0.68);

  // Fixed point at 0.5 regardless of language temperature
  assert.ok(Math.abs(calibrateTokenConfidence(0.5, 'th') - 0.5) < 1e-6);
  assert.ok(Math.abs(calibrateTokenConfidence(0.5, 'en') - 0.5) < 1e-6);
  assert.ok(Math.abs(calibrateTokenConfidence(0.5, 'et') - 0.5) < 1e-6);

  // Overconfident raw probabilities pull down toward 0.5 proportionally to T
  const calEn = calibrateTokenConfidence(0.95, 'en');
  const calTh = calibrateTokenConfidence(0.95, 'th');
  const calEt = calibrateTokenConfidence(0.95, 'et');
  assert.ok(calEn < 0.95 && calTh < calEn && calEt < calTh);
  assert.ok(calEt > 0.85);

  // Monotonic ordering preserved across range and clamped safely at extremes
  const low = calibrateTokenConfidence(0.2, 'th');
  const mid = calibrateTokenConfidence(0.6, 'th');
  const high = calibrateTokenConfidence(0.9, 'th');
  assert.ok(low < mid && mid < high);
  assert.ok(calibrateTokenConfidence(0, 'en') > 0 && calibrateTokenConfidence(0, 'en') < 0.05);
  assert.ok(calibrateTokenConfidence(1, 'en') < 1 && calibrateTokenConfidence(1, 'en') > 0.95);
  assert.equal(calibrateTokenConfidence(Number.NaN, 'en'), 0.5);
});

test('isEntityOrNumericText identifies numbers, currencies, Thai magnitudes, dates/times, and proper nouns while ignoring common words', () => {
  for (const entity of [
    '500',
    '฿250',
    '$40',
    '€12.50',
    '7:30',
    '14/03',
    'บาท',
    'หมื่น',
    'แสน',
    'ห้าร้อย',
    'March',
    'Starbucks',
    'Thonglor',
    'Tallinn',
    'BTS',
    'iPhone',
  ]) {
    assert.equal(isEntityOrNumericText(entity), true, `Expected entity=true for "${entity}"`);
  }

  for (const nonEntity of [
    'hello',
    'Hello',
    'The',
    'This',
    'Please',
    'Sorry',
    'Tere',
    'หิวข้าว',
    'กินข้าวกันนะ',
    '   ',
  ]) {
    assert.equal(
      isEntityOrNumericText(nonEntity),
      false,
      `Expected entity=false for "${nonEntity}"`
    );
  }

  // Sentence-start plain Title-Case words must NOT be flagged as proper-noun entities
  for (const sentenceStartWord of [
    'Testing',
    'Actually',
    'Morning',
    'Probably',
    'Testing this out',
  ]) {
    assert.equal(
      isEntityOrNumericText(sentenceStartWord, { isSentenceStart: true }),
      false,
      `Expected sentence-start non-entity for "${sentenceStartWord}"`
    );
  }

  // Digits, currencies, times/dates, Thai magnitudes, and ALL-CAPS/CamelCase acronyms
  // remain entities even at sentence start (and mid-sentence proper nouns still match).
  for (const sentenceStartEntity of [
    '500',
    '฿500',
    '7:30',
    'บาท',
    'ห้าร้อย',
    'ICU',
    'BTS',
    'iPhone',
    'Testing Starbucks',
  ]) {
    assert.equal(
      isEntityOrNumericText(sentenceStartEntity, { isSentenceStart: true }),
      true,
      `Expected sentence-start entity=true for "${sentenceStartEntity}"`
    );
  }
});

test('extractUncertainSpans merges adjacent subwords/tokens with exact char offsets and stricter entity threshold (0.68 vs 0.58)', () => {
  // Construct tokens where:
  // - "Meet at " is confident
  // - "Star" + "bucks" has calibrated ~0.635 -> below entity threshold 0.68 (flagged & merged!)
  // - " for " is confident
  // - "dinner" has calibrated ~0.64 -> above general threshold 0.58 (NOT flagged!)
  // - " at " is confident
  // - "7" + ":" + "30" has calibrated ~0.633 -> below entity threshold 0.68 (flagged & merged!)
  // - " maybe" has calibrated ~0.50 -> below general threshold 0.58 (flagged!)
  const tokens = [
    { text: 'Meet at ', calibratedConfidence: 0.95 },
    { text: 'Star', calibratedConfidence: 0.64 },
    { text: 'bucks', calibratedConfidence: 0.63 },
    { text: ' for ', calibratedConfidence: 0.94 },
    { text: 'dinner', calibratedConfidence: 0.64 },
    { text: ' at ', calibratedConfidence: 0.95 },
    { text: '7', calibratedConfidence: 0.62 },
    { text: ':', calibratedConfidence: 0.99 },
    { text: '30', calibratedConfidence: 0.64 },
    { text: ' maybe', calibratedConfidence: 0.5 },
  ];
  const fullText = tokens.map((t) => t.text).join('');
  const spans = extractUncertainSpans(tokens, 'en');

  assert.equal(spans.length, 3);
  const [span0, span1, span2] = spans;
  assert.ok(span0);
  assert.equal(span0.text, 'Starbucks');
  assert.equal(span0.isEntityOrNumber, true);
  assert.equal(fullText.slice(span0.start, span0.end), 'Starbucks');

  assert.ok(span1);
  assert.equal(span1.text, '7:30');
  assert.equal(span1.isEntityOrNumber, true);
  assert.equal(fullText.slice(span1.start, span1.end), '7:30');

  assert.ok(span2);
  assert.equal(span2.text, 'maybe');
  assert.equal(span2.isEntityOrNumber, undefined);
  assert.equal(fullText.slice(span2.start, span2.end), 'maybe');

  // Raw confidence input calibrates automatically (0.62 raw in EN -> ~0.597 cal -> flagged for entity "500" < 0.68!)
  const rawTokens = [
    { text: 'Pay ', confidence: 0.98, language: 'en' },
    { text: '500', confidence: 0.62, language: 'en' },
    { text: ' baht', confidence: 0.63, language: 'en' },
  ];
  const rawFull = rawTokens.map((t) => t.text).join('');
  const rawSpans = extractUncertainSpans(rawTokens, 'en');
  assert.equal(rawSpans.length, 1);
  const [rawSpan0] = rawSpans;
  assert.ok(rawSpan0);
  assert.equal(rawSpan0.text, '500 baht');
  assert.equal(rawSpan0.isEntityOrNumber, true);
  assert.equal(rawFull.slice(rawSpan0.start, rawSpan0.end), '500 baht');
});

test('extractUncertainSpans produces zero false positives on clear quiet-room speech, sentence-initial words, and single dipped BPE subwords', () => {
  // Clear quiet-room speech with raw confidence 0.74-0.85 including sentence-initial capitalized words
  const quietRoom1 = [
    { text: 'Testing', confidence: 0.74, language: 'en' },
    { text: ' this', confidence: 0.78, language: 'en' },
    { text: ' out', confidence: 0.85, language: 'en' },
  ];
  assert.deepEqual(extractUncertainSpans(quietRoom1, 'en'), []);

  // Multi-sentence quiet-room speech with capitalized word after period/question mark
  const quietRoom2 = [
    { text: 'Morning', confidence: 0.75, language: 'en' },
    { text: ' everyone.', confidence: 0.81, language: 'en' },
    { text: ' Actually', confidence: 0.74, language: 'en' },
    { text: ' everything', confidence: 0.79, language: 'en' },
    { text: ' works!', confidence: 0.83, language: 'en' },
    { text: ' Really?', confidence: 0.74, language: 'en' },
  ];
  assert.deepEqual(extractUncertainSpans(quietRoom2, 'en'), []);

  // Quiet-room Thai speech with raw conf 0.74-0.85
  const quietThai = [
    { text: 'วันนี้', confidence: 0.74, language: 'th' },
    { text: 'ไป', confidence: 0.78, language: 'th' },
    { text: 'กินข้าว', confidence: 0.84, language: 'th' },
  ];
  assert.deepEqual(extractUncertainSpans(quietThai, 'th'), []);

  // Word-level char-weighted average prevents flagging a clear word when one short BPE subword dips slightly
  const dippedSubword = [
    { text: 'We ', calibratedConfidence: 0.94 },
    { text: 'un', calibratedConfidence: 0.54 },
    { text: 'derstand', calibratedConfidence: 0.85 },
  ];
  assert.deepEqual(extractUncertainSpans(dippedSubword, 'en'), []);
});

test('extractUncertainSpans still flags genuinely garbled words, doubtful mid-sentence entities/numbers, and dipped entity subwords', () => {
  // Garbled word (raw 0.45) and doubtful mid-sentence proper noun + number (raw 0.62)
  const mixedTokens = [
    { text: 'Testing', confidence: 0.82, language: 'en' },
    { text: ' ', confidence: 0.99, language: 'en' },
    { text: 'garbled', confidence: 0.45, language: 'en' },
    { text: ' paid ', confidence: 0.95, language: 'en' },
    { text: '500', confidence: 0.62, language: 'en' },
    { text: ' at ', confidence: 0.95, language: 'en' },
    { text: 'Starbucks', confidence: 0.62, language: 'en' },
  ];
  const full = mixedTokens.map((t) => t.text).join('');
  const spans = extractUncertainSpans(mixedTokens, 'en');
  assert.equal(spans.length, 3);
  const [span0, span1, span2] = spans;
  assert.ok(span0 && span1 && span2);
  assert.equal(span0.text, 'garbled');
  assert.equal(span0.isEntityOrNumber, undefined);
  assert.equal(full.slice(span0.start, span0.end), 'garbled');
  assert.equal(span1.text, '500');
  assert.equal(span1.isEntityOrNumber, true);
  assert.equal(full.slice(span1.start, span1.end), '500');
  assert.equal(span2.text, 'Starbucks');
  assert.equal(span2.isEntityOrNumber, true);
  assert.equal(full.slice(span2.start, span2.end), 'Starbucks');

  // Sentence-initial garbled ordinary word is flagged without false entity classification
  const garbledStart = [
    { text: 'Testing', confidence: 0.45, language: 'en' },
    { text: ' okay', confidence: 0.92, language: 'en' },
  ];
  const startSpans = extractUncertainSpans(garbledStart, 'en');
  assert.equal(startSpans.length, 1);
  assert.equal(startSpans[0]?.text, 'Testing');
  assert.equal(startSpans[0]?.isEntityOrNumber, undefined);

  // Sentence-initial acronym/currency entity at doubtful confidence (raw 0.62) IS still flagged
  const startEntity = [
    { text: 'ICU', confidence: 0.62, language: 'en' },
    { text: ' room', confidence: 0.94, language: 'en' },
  ];
  const startEntitySpans = extractUncertainSpans(startEntity, 'en');
  assert.equal(startEntitySpans.length, 1);
  assert.equal(startEntitySpans[0]?.text, 'ICU');
  assert.equal(startEntitySpans[0]?.isEntityOrNumber, true);

  // Entity/number whose weighted average is >= 0.68 STILL flags when a subword dips < 0.55
  const dippedEntitySubword = [
    { text: 'Pay ', calibratedConfidence: 0.96 },
    { text: '5', calibratedConfidence: 0.5 },
    { text: '000', calibratedConfidence: 0.9 },
  ];
  const entitySubwordSpans = extractUncertainSpans(dippedEntitySubword, 'en');
  assert.equal(entitySubwordSpans.length, 1);
  assert.equal(entitySubwordSpans[0]?.text, '5000');
  assert.equal(entitySubwordSpans[0]?.isEntityOrNumber, true);

  // Unspaced Thai sentence still isolates a single genuinely garbled Thai word (raw 0.45)
  const garbledThai = [
    { text: 'วันนี้', confidence: 0.95, language: 'th' },
    { text: 'ไป', confidence: 0.95, language: 'th' },
    { text: 'พารากอน', confidence: 0.45, language: 'th' },
    { text: 'กับ', confidence: 0.95, language: 'th' },
    { text: 'เพื่อน', confidence: 0.95, language: 'th' },
  ];
  const thaiFull = garbledThai.map((t) => t.text).join('');
  const thaiSpans = extractUncertainSpans(garbledThai, 'th');
  assert.equal(thaiSpans.length, 1);
  const [thaiSpan0] = thaiSpans;
  assert.ok(thaiSpan0);
  assert.equal(thaiSpan0.text, 'พารากอน');
  assert.equal(thaiFull.slice(thaiSpan0.start, thaiSpan0.end), 'พารากอน');
});

test('computeSpeakingRate requires >= 1200ms and detects fast EN/ET (> 180 WPM) and Thai (> 4.5 syll/sec -> > 180 WPM eq)', () => {
  // Too short (< 1200ms) -> null
  assert.equal(
    computeSpeakingRate(
      [
        { text: 'Hello ', startMs: 0, endMs: 400 },
        { text: 'there', startMs: 400, endMs: 900 },
      ],
      'en'
    ),
    null
  );

  // Normal English: 5 words in 2500ms = 120 WPM -> not fast
  const normalEn = computeSpeakingRate(
    [
      { text: 'We should grab dinner tonight', startMs: 0, endMs: 2500 },
    ],
    'en'
  );
  assert.ok(normalEn);
  assert.equal(normalEn.wpm, 120);
  assert.equal(normalEn.durationMs, 2500);
  assert.equal(normalEn.isFast, false);

  // Fast English: 8 words in 2000ms = 240 WPM -> fast!
  const fastEn = computeSpeakingRate(
    [
      { text: 'I think we should leave right now please', startMs: 1000, endMs: 3000 },
    ],
    'en'
  );
  assert.ok(fastEn);
  assert.equal(fastEn.wpm, 240);
  assert.equal(fastEn.isFast, true);

  // Normal Thai: 21 Thai chars (~6 syllables) in 2000ms -> 3.0 syll/s -> 120 WPM eq -> not fast
  const normalTh = computeSpeakingRate(
    [{ text: 'ก'.repeat(21), startMs: 0, endMs: 2000 }],
    'th'
  );
  assert.ok(normalTh);
  assert.equal(normalTh.wpm, 120);
  assert.equal(normalTh.isFast, false);

  // Fast Thai: 35 Thai chars (~10 syllables) in 2000ms -> 5.0 syll/s -> 200 WPM eq -> fast!
  const fastTh = computeSpeakingRate(
    [{ text: 'ก'.repeat(35), startMs: 0, endMs: 2000 }],
    'th'
  );
  assert.ok(fastTh);
  assert.equal(fastTh.wpm, 200);
  assert.equal(fastTh.isFast, true);
});

test('isEntityOrNumericText covers Thai duration/magnitude/question units and Estonian quantity/currency words', () => {
  for (const entity of [
    'ชั่วโมง',
    'ครึ่ง',
    'เท่าไหร่',
    'กี่โมง',
    'poolteist',
    'paar',
    'kümmend',
  ]) {
    assert.equal(
      isEntityOrNumericText(entity),
      true,
      `Expected entity=true for "${entity}"`
    );
  }
});

test('computeSpeakingRate excludes Thai combining vowel/tone marks from syllable counts', () => {
  const rate = computeSpeakingRate(
    [{ text: 'ก่'.repeat(10), startMs: 0, endMs: 2000 }],
    'th'
  );
  assert.ok(rate);
  // 10 base Thai chars (not 20 raw codepoints) / 3.5 = 2.857 syllables / 2s -> 57 WPM eq.
  assert.equal(rate.wpm, 57);
});
