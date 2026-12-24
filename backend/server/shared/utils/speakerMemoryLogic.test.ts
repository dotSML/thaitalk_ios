import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addVocabularyTerm,
  buildSpeakerMemoryPromptBlock,
  createEmptySpeakerMemory,
  EMPTY_SPEAKER_MEMORY,
  extractCorrectionPair,
  extractLearnedVocabForAsr,
  parseSpeakerMemoryFromQuery,
  recordCorrection,
  removeMemoryItem,
  sanitizeSpeakerMemory,
  serializeRecentContextForQuery,
  serializeSpeakerMemoryForQuery,
} from './speakerMemoryLogic.ts';

test('extractCorrectionPair isolates the narrowest misheard word or phrase', () => {
  assert.deepEqual(
    extractCorrectionPair('Hey Laura, are you ready?', 'Hey Laur, are you ready?'),
    { heard: 'Laura', meant: 'Laur' }
  );
  assert.deepEqual(
    extractCorrectionPair('Let us eat at Tonkatsu', 'Let us eat at Thonglor'),
    { heard: 'Tonkatsu', meant: 'Thonglor' }
  );
  assert.deepEqual(
    extractCorrectionPair('พอยหิวไหม', 'พลอยหิวไหม'),
    { heard: 'พอย', meant: 'พลอย' }
  );
  // Long unspaced Thai sentence (> 40 chars) still isolates the changed word via Intl.Segmenter
  assert.deepEqual(
    extractCorrectionPair(
      'วันนี้ตอนเย็นเราไปกินข้าวแถวทองหล่อกับพอยกันไหมเธอ',
      'วันนี้ตอนเย็นเราไปกินข้าวแถวทองหล่อกับพลอยกันไหมเธอ'
    ),
    { heard: 'พอย', meant: 'พลอย' }
  );
  // Preserves compound Thai proper nouns without over-splitting the corrected word
  assert.deepEqual(
    extractCorrectionPair('ไปทองรอกันไหม', 'ไปทองหล่อกันไหม'),
    { heard: 'ทองรอ', meant: 'ทองหล่อ' }
  );
  assert.equal(extractCorrectionPair('Same sentence', 'same sentence'), null);
});

test('recordCorrection deduplicates mishearings and promotes meant term into vocabulary', () => {
  let mem = recordCorrection(EMPTY_SPEAKER_MEMORY, {
    heard: 'Laura',
    meant: 'Laur',
    lang: 'en',
  });
  assert.equal(mem.corrections.length, 1);
  assert.equal(mem.vocabulary.includes('Laur'), true);

  mem = recordCorrection(mem, {
    heard: 'laura',
    meant: 'Laur Sten',
    lang: 'en',
  });
  assert.equal(mem.corrections.length, 1);
  assert.equal(mem.corrections[0]?.meant, 'Laur Sten');
});

test('extractLearnedVocabForAsr preserves cross-script proper nouns/brands in directional turns and supports up to 4-word phrases and 40 terms', () => {
  let mem = addVocabularyTerm(EMPTY_SPEAKER_MEMORY, 'Laur');
  mem = addVocabularyTerm(mem, 'พลอย');
  mem = addVocabularyTerm(mem, 'Tallinn');
  mem = addVocabularyTerm(mem, 'อ้วน');
  mem = addVocabularyTerm(mem, 'The Coffee Club Bangkok');

  const thDir = extractLearnedVocabForAsr(mem, 'th-to-en', 'en');
  assert.deepEqual(
    thDir.sort(),
    ['Laur', 'Tallinn', 'The Coffee Club Bangkok', 'พลอย', 'อ้วน'].sort()
  );

  const enDir = extractLearnedVocabForAsr(mem, 'en-to-th', 'en');
  assert.deepEqual(
    enDir.sort(),
    ['Laur', 'Tallinn', 'The Coffee Club Bangkok', 'พลอย', 'อ้วน'].sort()
  );

  const autoBoth = extractLearnedVocabForAsr(mem, 'auto', 'en');
  assert.equal(autoBoth.length, 5);

  // Supports up to 40 vocabulary terms
  let largeMem = EMPTY_SPEAKER_MEMORY;
  for (let i = 0; i < 45; i++) {
    largeMem = addVocabularyTerm(largeMem, `Venue_${i}`);
  }
  assert.equal(largeMem.vocabulary.length, 40);
  assert.equal(extractLearnedVocabForAsr(largeMem, 'auto', 'en').length, 40);
});

test('vocabulary, corrections, prompt block, removeMemoryItem, and query round-trip stay clean and bounded', () => {
  let mem = addVocabularyTerm(EMPTY_SPEAKER_MEMORY, 'hello');
  mem = addVocabularyTerm(mem, 'Mochi');
  mem = addVocabularyTerm(mem, 'บี๋');
  mem = addVocabularyTerm(mem, 'ok');
  assert.deepEqual(mem.vocabulary.sort(), ['Mochi', 'บี๋'].sort());

  mem = recordCorrection(mem, { heard: 'Moshi', meant: 'Mochi', lang: 'en' });
  const promptBlock = buildSpeakerMemoryPromptBlock(mem);
  assert.match(promptBlock, /Mochi/);
  assert.match(promptBlock, /"Moshi" → "Mochi"/);

  const encoded = serializeSpeakerMemoryForQuery(mem);
  assert.ok(encoded.length > 0 && encoded.length <= 950);
  const decoded = parseSpeakerMemoryFromQuery(encoded);
  assert.equal(decoded.vocabulary.includes('Mochi'), true);
  assert.equal(decoded.corrections[0]?.meant, 'Mochi');

  const afterRemove = removeMemoryItem(mem, { kind: 'vocabulary', value: 'Mochi' });
  assert.equal(afterRemove.vocabulary.includes('Mochi'), false);
});

test('serializeSpeakerMemoryForQuery progressively trims oversized memory instead of dropping all items', () => {
  const largeMemory = {
    vocabulary: Array.from({ length: 10 }, (_, i) => `VocabularyItemNumber_${i}_ExtraLongName`),
    corrections: Array.from({ length: 6 }, (_, i) => ({
      id: `c-${i}`,
      heard: `LongMisheardPhrase_${i}_Alpha`,
      meant: `LongCorrectedPhrase_${i}_Beta`,
      lang: 'en' as const,
    })),
  };

  const encoded = serializeSpeakerMemoryForQuery(largeMemory);
  assert.ok(encoded.length > 0 && encoded.length <= 950);
  assert.ok(encodeURIComponent(encoded).length <= 1500);
  const decoded = parseSpeakerMemoryFromQuery(encoded);
  assert.ok(decoded.vocabulary.length > 0);

  const thaiHeavyMemory = {
    vocabulary: Array.from({ length: 10 }, (_, i) => `ร้านอาหารไทยอร่อยมาก_${i}`),
    corrections: Array.from({ length: 6 }, (_, i) => ({
      id: `ct-${i}`,
      heard: `คำที่ฟังผิดในภาษาไทย_${i}`,
      meant: `คำที่ถูกต้องในภาษาไทย_${i}`,
      lang: 'th' as const,
    })),
  };
  const encodedThai = serializeSpeakerMemoryForQuery(thaiHeavyMemory);
  assert.ok(encodedThai.length > 0 && encodedThai.length <= 950);
  assert.ok(encodeURIComponent(encodedThai).length <= 1500);
});

test('serializeRecentContextForQuery filters placeholder turns and stays within URL-encoded byte budget', () => {
  const ctx = [
    { speaker: 'en' as const, originalText: '(Spoken turn)', translatedText: 'สวัสดี' },
    { speaker: 'en' as const, originalText: 'First real message', translatedText: 'ข้อความแรก' },
    { speaker: 'th' as const, originalText: 'หิวข้าวหรือยังนะ', translatedText: 'Are you hungry yet?' },
  ];
  const encoded = serializeRecentContextForQuery(ctx);
  assert.ok(encoded.length > 0 && encoded.length <= 1100);
  assert.ok(encodeURIComponent(encoded).length <= 1100);
  const parsed = JSON.parse(encoded) as Array<{ originalText: string }>;
  assert.ok(parsed.length >= 1);
  assert.equal(parsed[parsed.length - 1]?.originalText, 'หิวข้าวหรือยังนะ');
});

test('sanitizeSpeakerMemory ignores legacy fields safely, returns fresh arrays, and bounds id length', () => {
  const a = createEmptySpeakerMemory();
  const b = createEmptySpeakerMemory();
  assert.notEqual(a.vocabulary, b.vocabulary);
  assert.equal(extractCorrectionPair('...', '?'), null);
  assert.equal(extractCorrectionPair('Hello!', 'Hello?'), null);

  const sanitized = sanitizeSpeakerMemory({
    vocabulary: ['Laur', 'ok'],
    corrections: [
      { id: 'x'.repeat(200), heard: 'Laura', meant: 'Laur', lang: 'en' },
    ],
    // Legacy fields from older app versions must be ignored cleanly
    styleNotes: [{ id: 'n1', note: 'Old style note', speaker: 'th' }],
    paceSamplesMs: [500],
    speakingPace: 'snappy',
    lastLearnedTurnCount: 4,
  });
  assert.deepEqual(sanitized.vocabulary, ['Laur']);
  assert.equal(sanitized.corrections[0]?.id.length, 64);
  assert.equal('styleNotes' in sanitized, false);
  assert.equal('speakingPace' in sanitized, false);
});

test('recordCorrection never promotes whole unspaced Thai sentences into vocabulary/ASR context terms', () => {
  const sentenceHeard =
    'วันนี้ตอนเย็นเราไปกินข้าวแถวทองหล่อกับพอยกันไหมเธอ';
  const sentenceMeant =
    'วันนี้ตอนเย็นเราไปกินข้าวแถวทองหล่อกับพลอยกันไหมเธอ';
  // Known extractCorrectionPair fixture from above isolates พอย -> พลอย.
  const mem = recordCorrection(EMPTY_SPEAKER_MEMORY, {
    heard: sentenceHeard,
    meant: sentenceMeant,
    lang: 'th',
  });
  assert.equal(mem.corrections.length, 1);
  assert.equal(mem.vocabulary.includes(sentenceMeant), false);
  assert.deepEqual(mem.vocabulary, ['พลอย']);

  const mem2 = recordCorrection(mem, {
    heard: 'พอย',
    meant: 'พลอย',
    lang: 'th',
  });
  assert.equal(mem2.vocabulary.includes('พลอย'), true);
  const asrTerms = extractLearnedVocabForAsr(mem2, 'auto', 'en');
  assert.equal(asrTerms.includes(sentenceMeant), false);
  assert.equal(asrTerms.includes('พลอย'), true);

  // A short full Thai sentence that whitespace-splits as one word is still rejected.
  const shortHeard = 'ไปกินข้าวกันไหม';
  const shortMeant = 'ไปกินข้าวด้วยกันไหม';
  const mem3 = recordCorrection(EMPTY_SPEAKER_MEMORY, {
    heard: shortHeard,
    meant: shortMeant,
    lang: 'th',
  });
  assert.equal(mem3.vocabulary.includes(shortMeant), false);
});

test('extractCorrectionPair char-diff fallback preserves combining-mark trim and rejects long single words', () => {
  assert.deepEqual(extractCorrectionPair('ท่า', 'ท้า'), {
    heard: 'ท่',
    meant: 'ท้',
  });
  assert.equal(extractCorrectionPair('a'.repeat(41), `${'a'.repeat(40)}b`), null);
  assert.deepEqual(extractCorrectionPair('hello world', 'hello there'), {
    heard: 'world',
    meant: 'there',
  });
  assert.equal(extractCorrectionPair('', ''), null);
  assert.equal(extractCorrectionPair('   ', 'hello'), null);

  const intl = Intl as unknown as { Segmenter: typeof Intl.Segmenter };
  const originalSegmenter = intl.Segmenter;
  try {
    intl.Segmenter = class {
      constructor() {
        throw new Error('segmenter unavailable');
      }
    } as unknown as typeof Intl.Segmenter;
    assert.deepEqual(extractCorrectionPair('ท่า', 'ท้า'), {
      heard: 'ท่',
      meant: 'ท้',
    });
    assert.deepEqual(extractCorrectionPair('ไปไหนมา', 'ไปไหนมาครับ'), {
      heard: 'ไปไหนมา',
      meant: 'ไปไหนมาครับ',
    });
  } finally {
    intl.Segmenter = originalSegmenter;
  }
});

test('speaker memory serialization trims caps and parse ignores malformed/oversized rows', () => {
  assert.equal(serializeSpeakerMemoryForQuery(undefined), '');
  assert.equal(serializeSpeakerMemoryForQuery(null), '');
  assert.equal(
    serializeSpeakerMemoryForQuery({ vocabulary: [], corrections: [] }),
    ''
  );

  const varied = {
    vocabulary: Array.from({ length: 10 }, (_, i) => `${i}${'v'.repeat(31)}`),
    corrections: Array.from({ length: 6 }, (_, i) => ({
      id: `c${i}`,
      heard: `${i}${'h'.repeat(27)}`,
      meant: `${i}${'m'.repeat(27)}`,
      lang: 'en' as const,
    })),
  };
  const encoded = serializeSpeakerMemoryForQuery(varied);
  assert.ok(encoded.length > 0 && encoded.length <= 950);
  assert.ok(encodeURIComponent(encoded).length <= 1500);
  const decoded = parseSpeakerMemoryFromQuery(encoded);
  assert.equal(decoded.vocabulary.length, 10);
  assert.equal(decoded.vocabulary[0]?.length, 32);
  assert.equal(decoded.corrections.length, 6);
  assert.deepEqual(decoded.corrections[0], {
    id: 'q-0',
    heard: `0${'h'.repeat(27)}`,
    meant: `0${'m'.repeat(27)}`,
    lang: 'en',
  });

  const emojiMemory = {
    vocabulary: Array.from({ length: 10 }, () => '😀'.repeat(16)),
    corrections: [],
  };
  const emojiEncoded = serializeSpeakerMemoryForQuery(emojiMemory);
  assert.ok(emojiEncoded.length > 0 && emojiEncoded.length <= 950);
  assert.ok(encodeURIComponent(emojiEncoded).length <= 1500);
  const emojiParsed = JSON.parse(emojiEncoded) as { v: string[] };
  assert.ok(emojiParsed.v.length >= 1 && emojiParsed.v.length < 10);
  assert.ok(emojiParsed.v.every((term) => term.length === 32));

  assert.deepEqual(parseSpeakerMemoryFromQuery(''), {
    vocabulary: [],
    corrections: [],
  });
  assert.deepEqual(parseSpeakerMemoryFromQuery('x'.repeat(1201)), {
    vocabulary: [],
    corrections: [],
  });
  assert.deepEqual(parseSpeakerMemoryFromQuery('not json'), {
    vocabulary: [],
    corrections: [],
  });
  assert.deepEqual(parseSpeakerMemoryFromQuery('null'), {
    vocabulary: [],
    corrections: [],
  });
  assert.deepEqual(
    parseSpeakerMemoryFromQuery(
      JSON.stringify({
        v: ['Ploy', 'ok', 'ploy', 'Mochi'],
        c: [
          ['H', 'M', 'et'],
          ['H2', 'M2', 'th'],
          ['H3', 'M3', 'bad'],
          'bad',
          { 0: 'x' },
        ],
      })
    ),
    {
      vocabulary: ['Ploy', 'Mochi'],
      corrections: [
        { id: 'q-0', heard: 'H', meant: 'M', lang: 'et' },
        { id: 'q-1', heard: 'H2', meant: 'M2', lang: 'th' },
        { id: 'q-2', heard: 'H3', meant: 'M3', lang: 'en' },
      ],
    }
  );
  assert.deepEqual(
    parseSpeakerMemoryFromQuery(
      JSON.stringify({ v: 'not-array', c: 'not-array' })
    ),
    { vocabulary: [], corrections: [] }
  );
});

test('sanitizeSpeakerMemory caps and dedupes entries; add/remove/prompt/ASR helpers lock edges', () => {
  const rawVocabulary: string[] = [
    'ok',
    '123',
    'x',
    '   ',
    'a'.repeat(60),
  ];
  for (let i = 0; i < 45; i++) {
    rawVocabulary.push(i % 2 === 0 ? `Term${i}` : `term${i}`);
  }
  const rawCorrections = [
    { heard: 'same', meant: 'SAME', lang: 'th' },
    { heard: 'bad', meant: '   ', lang: 'th' },
    { heard: 'h1', meant: 'm1', lang: 'xx' },
    { heard: 'h1', meant: 'm2', lang: 'en' },
    { heard: 'h2', meant: 'm2', lang: 'th' },
    ...Array.from({ length: 15 }, (_, i) => ({
      id: `id${i}`,
      heard: `H${i}`,
      meant: `M${i}`,
      lang: 'et',
    })),
  ];
  const sanitized = sanitizeSpeakerMemory({
    vocabulary: rawVocabulary,
    corrections: rawCorrections,
  });
  assert.equal(sanitized.vocabulary.length, 40);
  assert.equal(sanitized.vocabulary[0]?.length, 48);
  assert.equal(
    new Set(sanitized.vocabulary.map((term) => term.toLowerCase())).size,
    sanitized.vocabulary.length
  );
  assert.equal(sanitized.corrections.length, 12);
  assert.deepEqual(sanitized.corrections.slice(0, 3), [
    { id: 'corr-1', heard: 'h1', meant: 'm1', lang: 'en' },
    { id: 'corr-2', heard: 'h2', meant: 'm2', lang: 'th' },
    { id: 'id0', heard: 'H0', meant: 'M0', lang: 'et' },
  ]);
  assert.deepEqual(sanitizeSpeakerMemory(null), {
    vocabulary: [],
    corrections: [],
  });
  assert.deepEqual(sanitizeSpeakerMemory({ vocabulary: 'no', corrections: {} }), {
    vocabulary: [],
    corrections: [],
  });

  let mem = createEmptySpeakerMemory();
  for (let i = 0; i < 45; i++) mem = addVocabularyTerm(mem, `Word${i}`);
  assert.equal(mem.vocabulary.length, 40);
  assert.equal(mem.vocabulary[0], 'Word44');
  assert.equal(mem.vocabulary.includes('Word0'), false);
  const replaced = addVocabularyTerm(mem, '  word20  ');
  assert.equal(replaced.vocabulary[0], 'word20');
  assert.equal(
    replaced.vocabulary.filter((term) => term.toLowerCase() === 'word20').length,
    1
  );
  assert.equal(addVocabularyTerm(mem, 'ok'), mem);

  const baseMem = {
    vocabulary: ['A', 'B'],
    corrections: [
      { id: 'c1', heard: 'h', meant: 'm', lang: 'en' as const },
      { id: 'c2', heard: 'h2', meant: 'm2', lang: 'th' as const },
    ],
  };
  assert.deepEqual(
    removeMemoryItem(baseMem, { kind: 'correction', id: 'c1' }),
    {
      vocabulary: ['A', 'B'],
      corrections: [{ id: 'c2', heard: 'h2', meant: 'm2', lang: 'th' }],
    }
  );
  assert.deepEqual(
    removeMemoryItem(baseMem, { kind: 'vocabulary', value: 'A' }),
    { vocabulary: ['B'], corrections: baseMem.corrections }
  );
  assert.deepEqual(
    removeMemoryItem(baseMem, { kind: 'vocabulary', value: 'a' }),
    baseMem
  );

  const prompt = buildSpeakerMemoryPromptBlock({
    vocabulary: Array.from({ length: 14 }, (_, i) => `V${i}`),
    corrections: Array.from({ length: 8 }, (_, i) => ({
      id: `c${i}`,
      heard: `H${i}`,
      meant: `M${i}`,
      lang: 'en' as const,
    })),
  });
  assert.match(
    prompt,
    /V0, V1, V2, V3, V4, V5, V6, V7, V8, V9, V10, V11/
  );
  assert.equal(prompt.includes('V12'), false);
  assert.equal((prompt.match(/→/g) ?? []).length, 6);
  assert.ok(prompt.includes('"H5" → "M5"'));
  assert.equal(prompt.includes('"H6"'), false);
  assert.equal(
    buildSpeakerMemoryPromptBlock({ vocabulary: [], corrections: [] }),
    ''
  );
  assert.equal(buildSpeakerMemoryPromptBlock(null), '');

  let asrMem = createEmptySpeakerMemory();
  asrMem = addVocabularyTerm(asrMem, 'Ploy');
  asrMem = addVocabularyTerm(asrMem, 'ploy');
  asrMem = addVocabularyTerm(asrMem, 'one two three four');
  asrMem = addVocabularyTerm(asrMem, 'one two three four five');
  asrMem = addVocabularyTerm(asrMem, 'Starbucks');
  asrMem = recordCorrection(asrMem, {
    heard: 'Suan',
    meant: 'Suan Luang',
    lang: 'en',
  });
  assert.deepEqual(extractLearnedVocabForAsr(asrMem, 'auto', 'en'), [
    'Suan Luang',
    'Starbucks',
    'one two three four',
    'ploy',
  ]);
  assert.equal(extractLearnedVocabForAsr(undefined, 'auto', 'en').length, 0);
  assert.equal(
    extractLearnedVocabForAsr(EMPTY_SPEAKER_MEMORY, 'auto', 'en').length,
    0
  );

  assert.equal(
    recordCorrection(EMPTY_SPEAKER_MEMORY, {
      heard: '',
      meant: 'x',
      lang: 'en',
    }),
    EMPTY_SPEAKER_MEMORY
  );
  assert.equal(
    recordCorrection(EMPTY_SPEAKER_MEMORY, {
      heard: 'Same',
      meant: 'same',
      lang: 'en',
    }),
    EMPTY_SPEAKER_MEMORY
  );
});
