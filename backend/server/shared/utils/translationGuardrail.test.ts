import assert from 'node:assert/strict';
import test from 'node:test';
import {
  describeGuardrailRejection,
  detectEnglishMetaPhrase,
  detectEstonianMetaPhrase,
  evaluateTranslationGuardrail,
  hasDominantTokenLoop,
  isFaithfulRepeatedInterjection,
} from './translationGuardrail.ts';

test('TranslationGuardrail passes calibrated legitimate EN<->TH pairs', () => {
  const cases: Array<[string, string, 'en' | 'th']> = [
    ['Hi', 'สวัสดีครับ', 'th'],
    ['Yes.', 'ใช่ครับ', 'th'],
    ['No.', 'ไม่ครับ', 'th'],
    ['Thank you so much', 'ขอบคุณมากเลยนะครับ', 'th'],
    ['Never mind, it\'s totally fine', 'ไม่เป็นไร ไม่มีปัญหาเลยนะ', 'th'],
    ['Where is the nearest pharmacy?', 'ร้านขายยาที่ใกล้ที่สุดอยู่ที่ไหน', 'th'],
    ['I am allergic to peanuts and shellfish.', 'ฉันแพ้ถั่วลิสงและอาหารทะเลมีเปลือก', 'th'],
    ['Please take me to Suvarnabhumi Airport at 7:30.', 'ช่วยพาไปสนามบินสุวรรณภูมิตอนเจ็ดโมงครึ่งด้วยครับ', 'th'],
    ['Can you pay 500 baht for me?', 'ช่วยจ่าย 500 บาทให้หน่อยได้ไหม', 'th'],
    ['I would like to order pad thai and a glass of water, please.', 'ขอสั่งผัดไทยกับน้ำเปล่าหนึ่งแก้วครับ', 'th'],
    ['สวัสดีครับ', 'Hello.', 'en'],
    ['ไม่เป็นไร', 'No problem.', 'en'],
    ['ขอบคุณมากนะคะ', 'Thank you so much.', 'en'],
    ['ฉันแพ้ถั่วลิสง', 'I am allergic to peanuts.', 'en'],
    ['ช่วยพาไปสนามบินสุวรรณภูมิหน่อยได้ไหมคะ', 'Could you please take me to Suvarnabhumi Airport?', 'en'],
    ['เจอกันที่ Starbucks สาขาสยามตอนทุ่มหนึ่งนะ', 'See you at Starbucks Siam branch at 7 PM.', 'en'],
  ];

  for (const [sourceText, outputText, targetLang] of cases) {
    const result = evaluateTranslationGuardrail({ sourceText, outputText, targetLang });
    assert.equal(result.ok, true, `Expected pass for ${sourceText} -> ${outputText}: ${JSON.stringify(result)}`);
  }
});

test('TranslationGuardrail rejects English gloss appended to Thai and meta-commentary across all three cases', () => {
  const cases = [
    {
      sourceText: 'Never mind, it\'s totally fine',
      outputText:
        'ไม่เป็นไร ไม่มีปัญหาเลยนะ — This phrase carries a warm, reassuring Thai nuance that softens the refusal.',
      targetLang: 'th',
    },
    {
      sourceText: 'Thank you so much',
      outputText:
        'ขอบคุณมากครับ (Note: ครับ is a polite particle used by male speakers in Thai.)',
      targetLang: 'th',
    },
    {
      sourceText: 'Okay',
      outputText:
        'โอเคนะ ความหมายแฝงคือความสุภาพและช่วยเน้นความหมายของคำลงท้ายในภาษาไทย ฟังดูสุภาพและหมายเหตุว่าคำนี้ใช้ในบริบทที่เป็นกันเอง',
      targetLang: 'th',
    },
  ];

  for (const c of cases) {
    const result = evaluateTranslationGuardrail(c);
    assert.equal(result.ok, false, `Expected reject for ${JSON.stringify(c)}`);
  }
});

test('TranslationGuardrail rejects chatbot preambles, refusals, and pure-Thai meta commentary', () => {
  const rejected = [
    ['Hello', 'As an AI, I would be happy to translate this for you: สวัสดีครับ', 'th'],
    ['Hello', 'Here is the translation: สวัสดี', 'th'],
    ['What does mai pen rai mean?', '"Mai pen rai" literally means "it\'s nothing" in Thai.', 'en'],
    ['Okay', 'ได้เลย (Note: the particle นะ makes this sound softer and more polite.)', 'th'],
    ['Okay', 'ได้เลยนะ — คำลงท้ายนี้ช่วยเน้นความหมายและฟังดูสุภาพมากในภาษาไทย', 'th'],
    ['How do you say excuse me nicely?', 'ขอโทษนะครับ — This phrase carries a polite cultural nuance in Thai.', 'th'],
  ] as const;

  for (const [sourceText, outputText, targetLang] of rejected) {
    const result = evaluateTranslationGuardrail({ sourceText, outputText, targetLang });
    assert.equal(result.ok, false, `Expected reject for ${outputText}`);
  }
});

test('TranslationGuardrail rejects script purity contamination and decoder repetition loops', () => {
  const longSource = 'Please tell them we will arrive at the hotel around eight tonight.';
  const scriptContaminated = evaluateTranslationGuardrail({
    sourceText: longSource,
    outputText:
      'กรุณาบอกพวกเขาว่าเราจะไปถึงโรงแรมประมาณสองทุ่มคืนนี้ Please note this is a very good Thai nuance phrase that sounds natural and polite to native speakers.',
    targetLang: 'th',
  });
  assert.equal(scriptContaminated.ok, false);

  const englishWithThaiHallucination = evaluateTranslationGuardrail({
    sourceText: 'Hello, how are you doing today?',
    outputText: 'Hello สวัสดีครับ how are you doing today?',
    targetLang: 'en',
  });
  assert.equal(englishWithThaiHallucination.ok, false);

  const repeated = evaluateTranslationGuardrail({
    sourceText: 'Say hello to them for me please.',
    outputText: 'ฝากสวัสดีฝากสวัสดีฝากสวัสดีฝากสวัสดีฝากสวัสดีฝากสวัสดีฝากสวัสดีฝากสวัสดีฝากสวัสดีฝากสวัสดี',
    targetLang: 'th',
  });
  assert.equal(repeated.ok, false);

  const repeatedTokens = evaluateTranslationGuardrail({
    sourceText: 'Please repeat after me carefully.',
    outputText:
      'please repeat after me please repeat after me please repeat after me please repeat after me',
    targetLang: 'th',
  });
  assert.equal(repeatedTokens.ok, false);
});

test('TranslationGuardrail permits source brand names, numbers, and short replies with generous floor', () => {
  const brand = evaluateTranslationGuardrail({
    sourceText: 'Meet me at Starbucks Siam at 7:30 and bring 500 baht please.',
    outputText: 'เจอกันที่ Starbucks Siam ตอน 7:30 นะ ช่วยเอาเงิน 500 บาทมาด้วยครับ',
    targetLang: 'th',
  });
  assert.equal(brand.ok, true);

  const hi = evaluateTranslationGuardrail({
    sourceText: 'Hi',
    outputText: 'สวัสดีครับ',
    targetLang: 'th',
  });
  assert.equal(hi.ok, true);

  const metaInSource = evaluateTranslationGuardrail({
    sourceText: 'What is the nuance of kreng jai?',
    outputText: 'ความหมายแฝงของเกรงใจคืออะไร',
    targetLang: 'th',
  });
  // Blacklist phrases absent from source only; Thai phrase legitimately translates source.
  assert.equal(metaInSource.ok, true);
});


test('TranslationGuardrail allows Thailand, carries a bag, cultural centre, polite Thai questions, and Estonian purity', () => {
  const allowed = [
    ['ฉันอาศัยอยู่ในประเทศไทย', 'I live in Thailand.', 'en'],
    ['เขาถือกระเป๋าใบใหญ่', 'He carries a big bag.', 'en'],
    ['เจอกันที่ศูนย์วัฒนธรรมแห่งประเทศไทย', 'Meet at the Thailand Cultural Centre.', 'en'],
    ['สถานีอยู่ที่ไหน', 'สถานีอยู่ที่ไหนครับ', 'th'],
    ['คุณกินข้าวหรือยัง', 'คุณกินข้าวหรือยังคะ', 'th'],
    ['What is the nuance of kreng jai?', 'ความหมายแฝงของเกรงใจคืออะไรครับ', 'th'],
  ] as const;
  for (const [sourceText, outputText, targetLang] of allowed) {
    const result = evaluateTranslationGuardrail({ sourceText, outputText, targetLang });
    assert.equal(result.ok, true, `Expected pass for ${outputText}: ${JSON.stringify(result)}`);
  }

  const estonianThaiLeak = evaluateTranslationGuardrail({
    sourceText: 'Hello',
    outputText: 'Tere สวัสดี',
    targetLang: 'et',
  });
  assert.equal(estonianThaiLeak.ok, false);
  assert.equal(estonianThaiLeak.reason, 'script_purity');

  const longSource =
    'Today I woke up very early because I had to take a friend to the airport. After that I stopped to buy coffee at my usual shop before work. At noon I will have lunch with my colleagues at the Thai restaurant across the street. Then in the evening we have plans to see a movie together at the mall near home.';
  const naturalThai =
    'วันนี้ฉันตื่นเช้ามากเพราะต้องไปส่งเพื่อนที่สนามบินแต่เช้า หลังจากนั้นฉันแวะซื้อกาแฟที่ร้านประจำก่อนไปทำงาน ตอนเที่ยงฉันจะไปกินข้าวกับเพื่อนร่วมงานที่ร้านอาหารไทยใกล้ๆบึก แล้วตอนเย็นเรามีนัดไปดูหนังด้วยกันที่ห้างใกล้บ้าน แต่ถ้าฝนตกหนักเราก็คงต้องเปลี่ยนแผนไปกินข้าวที่บ้านแทน';
  const natural = evaluateTranslationGuardrail({
    sourceText: longSource,
    outputText: naturalThai,
    targetLang: 'th',
  });
  assert.equal(natural.ok, true, `Natural 4-sentence Thai must pass: ${JSON.stringify(natural)}`);
});

test('TranslationGuardrail rejects Estonian meta-commentary, catches Estonian-diacritic loops, and calibrates TH->ET expansion', () => {
  const metaSource = 'Hello, how are you doing today?';
  const metaCases = [
    [metaSource, 'Tõlge: Tere hommikust!', 'et'],
    [metaSource, 'Märkus: see on tervitus.', 'et'],
    [metaSource, 'See sõna tähendab tervitust.', 'et'],
    [metaSource, 'Eesti keeles tähendab see tervitust.', 'et'],
    [metaSource, 'Tere! See väljend tähendab tervitust.', 'et'],
    [metaSource, 'See võib tõlkida kui tere.', 'et'],
    [metaSource, 'Sõna-sõnalt tähendab see tervitust.', 'et'],
  ] as const;
  for (const [sourceText, outputText, targetLang] of metaCases) {
    const verdict = evaluateTranslationGuardrail({ sourceText, outputText, targetLang });
    assert.equal(verdict.ok, false, `Expected Estonian meta rejection for ${outputText}`);
    assert.equal(verdict.reason, 'meta_commentary');
  }

  // Ordinary Estonian sentences containing standalone "tähendab" or
  // "eesti keeles" must not be rejected as meta-commentary.
  const ordinaryCases = [
    ['หมายความว่าอะไร', 'Mida see tähendab?', 'et'],
    ['Mis see tähendab?', 'See tähendab, et homme sajab vihma.', 'et'],
    ['คุณพูดภาษาเอสโตเนียได้ไหม', 'Kas sa räägid eesti keeles?', 'et'],
    ['Kas sa räägid eesti keeles?', 'Ma ei räägi eesti keeles.', 'et'],
  ] as const;
  for (const [sourceText, outputText, targetLang] of ordinaryCases) {
    const verdict = evaluateTranslationGuardrail({ sourceText, outputText, targetLang });
    assert.equal(verdict.ok, true, `Expected pass for ordinary Estonian ${outputText}: ${JSON.stringify(verdict)}`);
  }

  // A literal translation of a language question stays allowed (no false positive).
  const literalQuestion = evaluateTranslationGuardrail({
    sourceText: 'What is the meaning of see?',
    outputText: 'Mida see tähendab?',
    targetLang: 'et',
    sourceLang: 'en',
  });
  assert.equal(literalQuestion.ok, true, JSON.stringify(literalQuestion));

  const literalGlossQuestion = evaluateTranslationGuardrail({
    sourceText: 'คำนี้หมายความว่าอะไร',
    outputText: 'Mida see sõna tähendab?',
    targetLang: 'et',
    sourceLang: 'th',
  });
  assert.equal(literalGlossQuestion.ok, true, JSON.stringify(literalGlossQuestion));

  for (const looped of ['tänatänatäna', 'õhtuõhtuõhtu']) {
    const verdict = evaluateTranslationGuardrail({
      sourceText: 'Thanks',
      outputText: looped,
      targetLang: 'et',
    });
    assert.equal(verdict.ok, false, `Expected repetition rejection for ${looped}`);
    assert.equal(verdict.reason, 'repetition_loop');
  }

  // TH -> ET compact Thai legitimately expands >2.0x into agglutinative Estonian.
  const thaiSource =
    'วันนี้ฉันตื่นเช้ามากเพราะต้องไปส่งเพื่อนที่สนามบินแต่เช้า';
  const etOutput =
    'Täna ärkasin ma väga vara, sest pidin hommikul sõbra lennujaama viima ja seejärel kohe tööle minema, enne kui päike üldse tõusis.';
  const ratio = Array.from(etOutput).length / Array.from(thaiSource).length;
  assert.ok(ratio > 2.0 && ratio <= 2.4, `fixture ratio ${ratio.toFixed(2)} should sit between old and new ET ceilings`);
  const etLong = evaluateTranslationGuardrail({
    sourceText: thaiSource,
    outputText: etOutput,
    targetLang: 'et',
    sourceLang: 'th',
  });
  assert.equal(etLong.ok, true, JSON.stringify(etLong));

  // Estonian output still rejects truly bloated TH -> ET expansions.
  const etBloated = evaluateTranslationGuardrail({
    sourceText: thaiSource,
    outputText: `${etOutput} ${etOutput}`,
    targetLang: 'et',
    sourceLang: 'th',
  });
  assert.equal(etBloated.ok, false);
  assert.equal(etBloated.reason, 'length_ratio');

  // TH -> EN keeps the tighter EN ceiling for the same source length.
  const enOutput =
    'Today I woke up very early because I had to take a friend to the airport in the morning and then go straight to work.';
  const enLong = evaluateTranslationGuardrail({
    sourceText: thaiSource,
    outputText: enOutput,
    targetLang: 'en',
    sourceLang: 'th',
  });
  assert.equal(enLong.ok, false);
  assert.equal(enLong.reason, 'length_ratio');
});

test('TranslationGuardrail passes real TH->EN language/meaning questions, quoted Thai source words, mid-sentence note:, and catches Finnish leakage in ET', () => {
  // EN_META_PATTERNS only applies to English targets and grants the literal
  // language-question exemption, so real TH->EN translations are not withheld.
  const speakThai = evaluateTranslationGuardrail({
    sourceText: 'คุณพูดภาษาไทยได้ไหม',
    outputText: 'Do you speak in Thai?',
    targetLang: 'en',
    sourceLang: 'th',
  });
  assert.equal(speakThai.ok, true, JSON.stringify(speakThai));

  const nuanceQuestion = evaluateTranslationGuardrail({
    sourceText: 'ความหมายแฝงของคำนี้คืออะไร',
    outputText: 'What is the nuance of this word?',
    targetLang: 'en',
    sourceLang: 'th',
  });
  assert.equal(nuanceQuestion.ok, true, JSON.stringify(nuanceQuestion));

  // Quoted Thai source word inside an English answer must not trip script purity.
  const quotedThai = evaluateTranslationGuardrail({
    sourceText: 'คำว่า สบายดี หมายถึงอะไร',
    outputText: 'What does สบายดี mean?',
    targetLang: 'en',
    sourceLang: 'th',
  });
  assert.equal(quotedThai.ok, true, JSON.stringify(quotedThai));

  // English meta patterns are gated off for Thai/Estonian targets.
  assert.equal(
    detectEnglishMetaPhrase({
      sourceText: 'Hello',
      outputText: 'There is a nuance here',
      targetLang: 'th',
    }),
    null
  );
  assert.equal(
    detectEnglishMetaPhrase({
      sourceText: 'Hello',
      outputText: 'There is a nuance here',
      targetLang: 'en',
    }),
    'nuance'
  );

  // "note:" is only meta as a leading assistant preface, not mid-sentence.
  const midNote = evaluateTranslationGuardrail({
    sourceText: 'กรุณาเขียนโน้ตว่าซื้อนม',
    outputText: 'Please write a note: buy milk.',
    targetLang: 'en',
    sourceLang: 'th',
  });
  assert.equal(midNote.ok, true, JSON.stringify(midNote));

  // Production Finnish-leakage detector for TH->ET.
  const finnishLeak = evaluateTranslationGuardrail({
    sourceText: 'สวัสดีครับ',
    outputText: 'Minä olen täällä.',
    targetLang: 'et',
    sourceLang: 'th',
  });
  assert.equal(finnishLeak.ok, false, JSON.stringify(finnishLeak));
  assert.equal(finnishLeak.reason, 'script_purity');
  assert.match(finnishLeak.detail ?? '', /finnish leakage: minä/);

  const cleanEstonian = evaluateTranslationGuardrail({
    sourceText: 'สวัสดีครับ',
    outputText: 'Tere!',
    targetLang: 'et',
    sourceLang: 'th',
  });
  assert.equal(cleanEstonian.ok, true, JSON.stringify(cleanEstonian));
});

test('TranslationGuardrail strips overlapping quoted source tokens case-insensitively and keeps longer Thai tokens', () => {
  const latinSource =
    'Please open App Starbucks and Starbucks again now for me';
  const latinOutput =
    'กรุณาเปิดแอป Starbucks Starbucks App Application ในวันนี้ตอนเช้านะครับ';
  const latinVerdict = evaluateTranslationGuardrail({
    sourceText: latinSource,
    outputText: latinOutput,
    targetLang: 'th',
  });
  assert.equal(latinVerdict.ok, true, JSON.stringify(latinVerdict));

  const upperSource = 'Please open app now because we need it today soon.';
  const upperOutput =
    'กรุณาเปิด APP ในวันนี้ตอนเช้าและไปที่ร้านกาแฟกับเพื่อนนะครับ APPLICATION';
  const upperVerdict = evaluateTranslationGuardrail({
    sourceText: upperSource,
    outputText: upperOutput,
    targetLang: 'th',
  });
  assert.equal(upperVerdict.ok, true, JSON.stringify(upperVerdict));

  const thaiSource =
    'คำว่า สบายดีมาก หมายถึงอะไร และทำไมคนไทยถึงพูดแบบนี้กันบ่อยมากในชีวิตประจำวัน';
  const thaiOutput =
    'What does สบายดีมาก mean when people say it สบายดีมาก every day in Thailand?';
  const thaiVerdict = evaluateTranslationGuardrail({
    sourceText: thaiSource,
    outputText: thaiOutput,
    targetLang: 'en',
  });
  assert.equal(thaiVerdict.ok, true, JSON.stringify(thaiVerdict));

  const nonQuotedLatin = evaluateTranslationGuardrail({
    sourceText: 'Hello',
    outputText:
      'สวัสดีครับ HelloHelloHello และ HelloHelloHello กับ HelloHelloHello นะครับทุกคน',
    targetLang: 'th',
  });
  assert.equal(nonQuotedLatin.ok, false, JSON.stringify(nonQuotedLatin));
});

test('detectEstonianMetaPhrase covers all patterns, literal-question exemptions, and bypass bounds', () => {
  const patterns: Array<[string, string]> = [
    ['Tõlge: Tere!', 'tõlge:'],
    ['Märkus: see on tervitus.', 'märkus:'],
    ['Selgitus: see on tervitus.', 'selgitus:'],
    ['Tähendus: see on tervitus.', 'tähendus:'],
    ['Eesti keeles tähendab see tervitust.', 'eesti keeles tähendab see'],
    ['See väljend tähendab tervitust.', 'see väljend tähendab'],
    ['See sõna tähendab tervitust.', 'see sõna tähendab'],
    ['Tai keeles tähendab see tervitust.', 'tai keeles tähendab'],
    ['See võib tõlkida kui tere.', 'võib tõlkida kui'],
    ['Sõna-sõnalt tähendab see tervitust.', 'sõna-sõnalt tähendab'],
    ['"tere" tähendab tervitust', 'quoted gloss'],
  ];
  for (const [outputText, expected] of patterns) {
    assert.equal(
      detectEstonianMetaPhrase({
        sourceText: 'Hello there, how are you today?',
        outputText,
        targetLang: 'et',
      }),
      expected,
      outputText
    );
  }

  assert.equal(
    detectEstonianMetaPhrase({
      sourceText: 'What does this word mean?',
      outputText: 'Mida see sõna tähendab?',
      targetLang: 'et',
      sourceLang: 'en',
    }),
    null
  );
  assert.equal(
    detectEstonianMetaPhrase({
      sourceText: 'Hello',
      outputText: 'Mida see sõna tähendab',
      targetLang: 'et',
    }),
    'see sõna tähendab'
  );
  assert.equal(
    detectEstonianMetaPhrase({
      sourceText: 'word?',
      outputText: `Mida see sõna tähendab? ${'a'.repeat(70)}?`,
      targetLang: 'et',
    }),
    'see sõna tähendab'
  );
  assert.equal(
    detectEstonianMetaPhrase({
      sourceText: 'What does this word mean?',
      outputText: 'Tõlge: Mida see sõna tähendab?',
      targetLang: 'et',
    }),
    'tõlge:'
  );
  assert.equal(
    detectEstonianMetaPhrase({
      sourceText: 'See sõna tähendab midagi.',
      outputText: 'See sõna tähendab tervitust.',
      targetLang: 'et',
    }),
    null
  );
  // Estonian meta patterns are not target-gated; only the literal-question
  // exemption requires targetLang === 'et'.
  assert.equal(
    detectEstonianMetaPhrase({
      sourceText: 'Hello',
      outputText: 'See sõna tähendab tervitust.',
      targetLang: 'en',
    }),
    'see sõna tähendab'
  );
  assert.equal(
    detectEstonianMetaPhrase({
      sourceText: 'Hello',
      outputText: 'See sõna tähendab tervitust.',
      targetLang: ' ET ',
    }),
    'see sõna tähendab'
  );
  assert.equal(
    detectEstonianMetaPhrase({
      sourceText: 'Hello',
      outputText: 'Mida see tähendab?',
      targetLang: 'et',
    }),
    null
  );
});

test('detectEnglishMetaPhrase honors abbreviated targets, source exclusions, and literal question exemptions', () => {
  assert.equal(
    detectEnglishMetaPhrase({
      sourceText: 'Hello',
      outputText: 'There is a nuance here',
      targetLang: 'english',
    }),
    'nuance'
  );
  assert.equal(
    detectEnglishMetaPhrase({
      sourceText: 'Hello',
      outputText: 'There is a nuance here',
      targetLang: 'EN-us',
    }),
    'nuance'
  );
  assert.equal(
    detectEnglishMetaPhrase({
      sourceText: 'Hello',
      outputText: 'There is a nuance here',
      targetLang: 'et',
    }),
    null
  );
  assert.equal(
    detectEnglishMetaPhrase({
      sourceText: 'Explain the nuance here',
      outputText: 'There is a nuance here',
      targetLang: 'en',
    }),
    null
  );
  assert.equal(
    detectEnglishMetaPhrase({
      sourceText: 'What does this Thai word mean?',
      outputText: 'What does this word mean?',
      targetLang: 'en',
      sourceLang: 'th',
    }),
    null
  );
  assert.equal(
    detectEnglishMetaPhrase({
      sourceText: 'What does this Thai word mean?',
      outputText: 'This phrase means something.',
      targetLang: 'en',
    }),
    'this phrase means'
  );
  assert.equal(
    detectEnglishMetaPhrase({
      sourceText: 'What does this Thai word mean?',
      outputText: 'This phrase means something?',
      targetLang: 'en',
    }),
    null
  );
  assert.equal(
    detectEnglishMetaPhrase({
      sourceText: 'Hello ' + 'x'.repeat(200),
      outputText: 'This phrase means something?',
      targetLang: 'en',
    }),
    'this phrase means'
  );
  assert.equal(
    detectEnglishMetaPhrase({
      sourceText: 'What does this Thai word mean?',
      outputText: 'Nuance and this phrase means something?',
      targetLang: 'en',
    }),
    'nuance'
  );
});

test('TranslationGuardrail enforces parenthetical/dash ratio boundaries and source-gated skips', () => {
  const source =
    'Please remember to bring your passport and your hotel reservation to the airport tomorrow morning';
  const base =
    'สวัสดีครับวันนี้เราจะไปกินข้าวด้วยกันที่ร้านอาหารใกล้บ้าน';

  const overParenthetical = evaluateTranslationGuardrail({
    sourceText: source,
    outputText: `${base.slice(0, 31)} (ใช้กับผู้ชาย)`,
    targetLang: 'th',
  });
  assert.equal(overParenthetical.ok, false);
  assert.equal(overParenthetical.reason, 'parenthetical_gloss');
  assert.match(overParenthetical.detail ?? '', /trailing parenthetical 14\/46/);

  const exactParenthetical = evaluateTranslationGuardrail({
    sourceText: source,
    outputText: `${base.slice(0, 32)} (ใช้กับผู้ชาย)`,
    targetLang: 'th',
  });
  assert.equal(exactParenthetical.ok, true, JSON.stringify(exactParenthetical));

  const overDash = evaluateTranslationGuardrail({
    sourceText: source,
    outputText: `${base.slice(0, 31)} — ใช้กับผู้ชาย`,
    targetLang: 'th',
  });
  assert.equal(overDash.ok, false);
  assert.equal(overDash.reason, 'parenthetical_gloss');
  assert.match(overDash.detail ?? '', /dash gloss 14\/46/);

  const exactDash = evaluateTranslationGuardrail({
    sourceText: source,
    outputText: `${base.slice(0, 32)} — ใช้กับผู้ชาย`,
    targetLang: 'th',
  });
  assert.equal(exactDash.ok, true, JSON.stringify(exactDash));

  const enDashOver = evaluateTranslationGuardrail({
    sourceText: source,
    outputText: `${base.slice(0, 31)} – ใช้กับผู้ชาย`,
    targetLang: 'th',
  });
  assert.equal(enDashOver.ok, false);
  assert.equal(enDashOver.reason, 'parenthetical_gloss');

  const sourceHasParen = evaluateTranslationGuardrail({
    sourceText: `${source} (important)`,
    outputText: `${base.slice(0, 10)}(ใช้กับผู้ชาย)`,
    targetLang: 'th',
  });
  assert.equal(sourceHasParen.ok, true, JSON.stringify(sourceHasParen));

  const sourceHasDash = evaluateTranslationGuardrail({
    sourceText: `${source} - important`,
    outputText: `${base.slice(0, 10)} — ใช้กับผู้ชาย`,
    targetLang: 'th',
  });
  assert.equal(sourceHasDash.ok, true, JSON.stringify(sourceHasDash));
});

test('TranslationGuardrail n-gram loop guard enforces span and normalization boundaries', () => {
  const longSource =
    'Please tell me what happened at the meeting this afternoon because I was late.';
  const cases: Array<[string, boolean]> = [
    ['one two three four one two three four one two three four', false],
    ['a b c a b c a b c a b c', false],
    ['a b c a b c a b c', false],
    ['One, two three four! one two three four one two three four', false],
    ['a b c d a b c d', true],
    ['a b c d e a b c d e a b c d e', false],
    ['one two three four one two three four', true],
  ];
  for (const [outputText, expectedOk] of cases) {
    const verdict = evaluateTranslationGuardrail({
      sourceText: longSource,
      outputText,
      targetLang: 'en',
    });
    assert.equal(verdict.ok, expectedOk, `${outputText}: ${JSON.stringify(verdict)}`);
    if (!expectedOk) assert.equal(verdict.reason, 'repetition_loop');
  }
  const twoRepeats = evaluateTranslationGuardrail({
    sourceText: 'Thanks a lot for coming today',
    outputText: 'hellohello',
    targetLang: 'en',
  });
  assert.equal(twoRepeats.ok, true, JSON.stringify(twoRepeats));
  const threeUnspaced = evaluateTranslationGuardrail({
    sourceText: 'Thanks a lot for coming today',
    outputText: 'hellohellohello',
    targetLang: 'en',
  });
  assert.equal(threeUnspaced.ok, false);
  assert.equal(threeUnspaced.reason, 'repetition_loop');
});

test('TranslationGuardrail catches separator/punctuation Thai loops and short multi-word n-gram loops', () => {
  const loops: Array<[string, string, 'en' | 'th']> = [
    ['Okay', 'โอเค โอเค โอเค', 'th'],
    ['Okay', 'โอเค, โอเค, โอเค', 'th'],
    ['Okay', 'โอเค. โอเค. โอเค.', 'th'],
    ['Okay', 'ครับ โอเค โอเค โอเค', 'th'],
    ['Hello', 'Huh? Huh? Huh? Huh?', 'en'],
    ['Thank you', 'thank you thank you thank you', 'en'],
    ['I am fine', 'I am fine I am fine I am fine', 'en'],
    ['How are you doing today, my friend?', 'สบายดี ไหม สบายดี ไหม สบายดี ไหม', 'th'],
  ];
  for (const [sourceText, outputText, targetLang] of loops) {
    const verdict = evaluateTranslationGuardrail({
      sourceText,
      outputText,
      targetLang,
    });
    assert.equal(
      verdict.ok,
      false,
      `Expected loop rejection for ${outputText}: ${JSON.stringify(verdict)}`
    );
    assert.equal(verdict.reason, 'repetition_loop', outputText);
  }
});

test('TranslationGuardrail preserves legitimate emphasis, unspaced pairs, and source-driven triple repetition', () => {
  const legitimate: Array<[string, string, 'en' | 'th']> = [
    ['Hello friend', 'สวัสดี สวัสดี', 'th'],
    ['Thank you so much', 'มากๆ', 'th'],
    ['Hello', 'hellohello', 'en'],
    ['No, no, no!', 'ไม่ ไม่ ไม่!', 'th'],
  ];
  for (const [sourceText, outputText, targetLang] of legitimate) {
    const verdict = evaluateTranslationGuardrail({
      sourceText,
      outputText,
      targetLang,
    });
    assert.equal(
      verdict.ok,
      true,
      `Expected pass for ${sourceText} -> ${outputText}: ${JSON.stringify(verdict)}`
    );
  }
});

test('TranslationGuardrail handles empty/abbreviated codes, TH->ET expansion boundaries, and descriptions', () => {
  const emptyTarget = evaluateTranslationGuardrail({
    sourceText: 'Hi',
    outputText: 'สวัสดีครับ',
    targetLang: '',
  });
  assert.equal(emptyTarget.ok, true, JSON.stringify(emptyTarget));

  const thaiTargetTrimmed = evaluateTranslationGuardrail({
    sourceText:
      'Please tell me everything that happened during the meeting this afternoon because I missed it.',
    outputText: 'Hello there my friend how are you doing today',
    targetLang: ' tH ',
  });
  assert.equal(thaiTargetTrimmed.ok, false);
  assert.equal(thaiTargetTrimmed.reason, 'script_purity');
  assert.match(thaiTargetTrimmed.detail ?? '', /latin share .*0\.35/);

  const englishAbbrev = evaluateTranslationGuardrail({
    sourceText:
      'วันนี้ฉันตื่นเช้ามากเพราะต้องไปส่งเพื่อนที่สนามบินแต่เช้าและจะกลับบ้านตอนเย็น',
    outputText: 'สวัสดีครับ',
    targetLang: 'english',
  });
  assert.equal(englishAbbrev.ok, false);
  assert.equal(englishAbbrev.reason, 'script_purity');
  assert.match(englishAbbrev.detail ?? '', /thai share .*0\.20/);

  const tenScalarThai = 'ก'.repeat(10);
  const fortyTwoLatin = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOP';
  assert.equal(fortyTwoLatin.length, 42);
  const thToEtAtCeiling = evaluateTranslationGuardrail({
    sourceText: tenScalarThai,
    outputText: fortyTwoLatin,
    targetLang: 'et',
    sourceLang: ' th ',
  });
  assert.equal(thToEtAtCeiling.ok, true, JSON.stringify(thToEtAtCeiling));
  const thToEtWithLongSourceCode = evaluateTranslationGuardrail({
    sourceText: tenScalarThai,
    outputText: fortyTwoLatin,
    targetLang: 'et',
    sourceLang: 'thai',
  });
  assert.equal(thToEtWithLongSourceCode.ok, true);
  // When sourceLang is omitted, Thai-script source still gets the TH->ET
  // expansion ceiling (parity with TranslationGuardrail.swift).
  const thToEtMissingSourceCode = evaluateTranslationGuardrail({
    sourceText: tenScalarThai,
    outputText: fortyTwoLatin,
    targetLang: 'et',
  });
  assert.equal(
    thToEtMissingSourceCode.ok,
    true,
    JSON.stringify(thToEtMissingSourceCode)
  );
  // An explicit non-Thai sourceLang must not infer TH->ET from Thai source text.
  const thToEtExplicitEnglishSource = evaluateTranslationGuardrail({
    sourceText: tenScalarThai,
    outputText: fortyTwoLatin,
    targetLang: 'et',
    sourceLang: 'en',
  });
  assert.equal(thToEtExplicitEnglishSource.ok, false);
  assert.equal(thToEtExplicitEnglishSource.reason, 'length_ratio');
  const thToEnAtCeiling = evaluateTranslationGuardrail({
    sourceText: tenScalarThai,
    outputText: fortyTwoLatin,
    targetLang: 'en',
    sourceLang: 'th',
  });
  assert.equal(thToEnAtCeiling.ok, false);
  assert.equal(thToEnAtCeiling.reason, 'length_ratio');

  assert.equal(
    describeGuardrailRejection({
      ok: false,
      reason: 'meta_commentary',
      detail: 'meta phrase: nuance',
    }),
    'meta_commentary (meta phrase: nuance)'
  );
  assert.equal(
    describeGuardrailRejection({ ok: false, reason: 'empty_output' }),
    'empty_output'
  );
  assert.equal(describeGuardrailRejection({ ok: false }), 'unknown');
});

test('TranslationGuardrail checks repetition loops before trailing glosses', () => {
  const verdict = evaluateTranslationGuardrail({
    sourceText: 'Hello',
    outputText: 'สวัสดี—สวัสดี—สวัสดี',
    targetLang: 'th',
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'repetition_loop');
});

test('TranslationGuardrail infers TH->ET expansion ceiling when sourceLang is omitted', () => {
  const mediumThaiSource = 'ก'.repeat(20);
  const etMediumOutput =
    'Tere hommikust, kas sa tuled täna linna koos meiega?';
  const mediumVerdict = evaluateTranslationGuardrail({
    sourceText: mediumThaiSource,
    outputText: etMediumOutput,
    targetLang: 'et',
  });
  assert.equal(mediumVerdict.ok, true, JSON.stringify(mediumVerdict));

  const thaiSource =
    'วันนี้ฉันตื่นเช้ามากเพราะต้องไปส่งเพื่อนที่สนามบินแต่เช้า';
  const etOutput =
    'Täna ärkasin ma väga vara, sest pidin hommikul sõbra lennujaama viima ja seejärel kohe tööle minema, enne kui päike üldse tõusis.';
  const longVerdict = evaluateTranslationGuardrail({
    sourceText: thaiSource,
    outputText: etOutput,
    targetLang: 'et',
  });
  assert.equal(longVerdict.ok, true, JSON.stringify(longVerdict));

  const nonThaiSource = 'abcdefghijklmnopqrst';
  const nonThaiVerdict = evaluateTranslationGuardrail({
    sourceText: nonThaiSource,
    outputText: etMediumOutput,
    targetLang: 'et',
  });
  assert.equal(nonThaiVerdict.ok, false);
  assert.equal(nonThaiVerdict.reason, 'length_ratio');
});

test('isFaithfulRepeatedInterjection enforces strict repeated-interjection shape', () => {
  const allowed: Array<[string, string]> = [
    ['No, no, no!', 'ไม่ ไม่ ไม่!'],
    ['No, no, no!', 'ไม่ ไม่ ไม่ ครับ'],
    ['No, no, no, no!', 'ไม่ ไม่ ไม่ ไม่!'],
    ['No, no, no, no!', 'ไม่ ไม่ ไม่ ครับ'],
    ['Oh no, no, no!', 'ไม่ ไม่ ไม่!'],
    ['Yes, yes, yes!', 'ครับ ครับ ครับ'],
    ['Yes, yes, yes!', 'ใช่ใช่ใช่'],
    ['Yes, yes, yes!', 'ครับครับครับ'],
    ['No, no, no!', 'ไม่ไม่ไม่'],
    ["Wait, wait, wait, I'm coming", 'รอเดี๋ยว รอเดี๋ยว รอเดี๋ยว ฉันกำลังไป'],
    ['ไม่ ไม่ ไม่ อย่าไป', "No, no, no, don't go"],
  ];
  for (const [source, output] of allowed) {
    assert.equal(
      isFaithfulRepeatedInterjection(output, source),
      true,
      `${source} -> ${output}`
    );
  }

  const rejected: Array<[string, string]> = [
    ['No, no, no!', 'ครับ okay okay okay'],
    ['No, no, no!', 'ไม่ ไม่ ไม่ ไม่ ไม่'],
    ['Okay', 'โอเค โอเค โอเค'],
    ['', 'okay okay okay'],
    ['No, no, no, I really mean it!', 'ไม่ ไม่ ไม่!'],
    ['No, no, no!', 'ไม่ ไม่ ไม่ ครับ ครับ'],
    ['No, no, no!', 'ครับ ครับ ครับ ครับ'],
    ['No, no, no!', 'ไม่ไม่ไม่ไม่'],
    ['No, no, no, no, no!', 'ไม่ ไม่ ไม่ ไม่ ไม่'],
    ["Wait, wait, wait, I'm coming", 'รอเดี๋ยว รอเดี๋ยว รอเดี๋ยว รอเดี๋ยว ฉันกำลังไป'],
  ];
  for (const [source, output] of rejected) {
    assert.equal(
      isFaithfulRepeatedInterjection(output, source),
      false,
      `${source} -> ${output}`
    );
  }
});

test('TranslationGuardrail allows strictly faithful repeated interjections and rejects violations', () => {
  const faithfulPass: Array<[string, string]> = [
    ['No, no, no!', 'ไม่ ไม่ ไม่!'],
    ['No, no, no!', 'ไม่ ไม่ ไม่ ครับ'],
    ['No, no, no, no!', 'ไม่ ไม่ ไม่ ไม่!'],
    ['No, no, no, no!', 'ไม่ ไม่ ไม่ ครับ'],
    ['Yes, yes, yes!', 'ครับ ครับ ครับ'],
    ['Yes, yes, yes!', 'ใช่ใช่ใช่'],
    ['Yes, yes, yes!', 'ครับครับครับ'],
    ['No, no, no!', 'ไม่ไม่ไม่'],
    ["Wait, wait, wait, I'm coming", 'รอเดี๋ยว รอเดี๋ยว รอเดี๋ยว ฉันกำลังไป'],
  ];
  for (const [sourceText, outputText] of faithfulPass) {
    const verdict = evaluateTranslationGuardrail({
      sourceText,
      outputText,
      targetLang: 'th',
    });
    assert.equal(
      verdict.ok,
      true,
      `${sourceText} -> ${outputText}: ${JSON.stringify(verdict)}`
    );
  }

  const englishEmbedded = evaluateTranslationGuardrail({
    sourceText: 'ไม่ ไม่ ไม่ อย่าไป',
    outputText: "No, no, no, don't go",
    targetLang: 'en',
    sourceLang: 'th',
  });
  assert.equal(englishEmbedded.ok, true, JSON.stringify(englishEmbedded));

  const faithfulReject: Array<[string, string]> = [
    ['No, no, no!', 'ครับ okay okay okay'],
    ['No, no, no!', 'ไม่ ไม่ ไม่ ไม่ ไม่'],
    ['Okay', 'โอเค โอเค โอเค'],
    ['', 'okay okay okay'],
    ['No, no, no!', 'ครับ ครับ ครับ ครับ'],
    ['No, no, no!', 'ไม่ไม่ไม่ไม่'],
  ];
  for (const [sourceText, outputText] of faithfulReject) {
    const verdict = evaluateTranslationGuardrail({
      sourceText,
      outputText,
      targetLang: 'th',
    });
    assert.equal(
      verdict.ok,
      false,
      `${sourceText} -> ${outputText}: ${JSON.stringify(verdict)}`
    );
    assert.equal(
      verdict.reason,
      'repetition_loop',
      `${sourceText} -> ${outputText}: ${JSON.stringify(verdict)}`
    );
  }
});

test('TranslationGuardrail tightens unspaced Thai loops while allowing source-matched repeats', () => {
  const naturalSource = 'The weather is very nice today';
  const accidental = evaluateTranslationGuardrail({
    sourceText: naturalSource,
    outputText: 'วันนี้อากาศดีดีดีนะครับ',
    targetLang: 'th',
  });
  assert.equal(accidental.ok, true, JSON.stringify(accidental));

  const twoScalarTriple = evaluateTranslationGuardrail({
    sourceText: 'abcdefghijklmnopqrstuvwxyz',
    outputText: 'นะนะนะ',
    targetLang: 'th',
  });
  assert.equal(twoScalarTriple.ok, true, JSON.stringify(twoScalarTriple));

  const ungroundedLoops: Array<[string, 'th' | 'en']> = [
    ['ไม่ไม่ไม่', 'th'],
    ['สวัสดีสวัสดีสวัสดี', 'th'],
    ['ครับครับครับ', 'th'],
    ['นะ นะ นะ', 'th'],
    ['นะนะนะนะ', 'th'],
    ['สวัสดีสวัสดีสวัสดีสวัสดีสวัสดี', 'th'],
    ['no no no', 'en'],
    ['no no no no', 'en'],
    ['hello hello hello hello hello', 'en'],
    ['hellohellohello', 'en'],
  ];
  const longSource = 'abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz';
  for (const [outputText, targetLang] of ungroundedLoops) {
    const verdict = evaluateTranslationGuardrail({
      sourceText: longSource,
      outputText,
      targetLang,
    });
    assert.equal(
      verdict.ok,
      false,
      `${outputText}: ${JSON.stringify(verdict)}`
    );
    assert.equal(verdict.reason, 'repetition_loop', outputText);
  }
});

test('TranslationGuardrail catches punctuation-separated Latin loops while preserving decimals and contractions', () => {
  for (const outputText of ['okay,okay,okay', 'okay...okay...okay']) {
    const verdict = evaluateTranslationGuardrail({
      sourceText: 'Okay, that is fine.',
      outputText,
      targetLang: 'en',
    });
    assert.equal(
      verdict.ok,
      false,
      `${outputText}: ${JSON.stringify(verdict)}`
    );
    assert.equal(verdict.reason, 'repetition_loop', outputText);
  }

  const clean = evaluateTranslationGuardrail({
    sourceText: "It costs 3.14 dollars, don't worry.",
    outputText: "It costs 3.14 dollars, don't worry.",
    targetLang: 'en',
  });
  assert.equal(clean.ok, true, JSON.stringify(clean));
});

test('TranslationGuardrail catches non-consecutive dominant-token loops while preserving natural speech and faithful interjections', () => {
  const longSource =
    'Please tell me what happened at the meeting this afternoon because I was late.';
  const thaiSource =
    'กรุณาบอกฉันว่าเกิดอะไรขึ้นในการประชุมตอนบ่ายนี้เพราะฉันมาสาย';

  const dominantLoops = [
    'like, yeah, like, no, like, wait, like, like',
    'like, yeah, like, like, like',
    'แบบว่า นะ แบบว่า คือ แบบว่า ก็ แบบว่า แบบว่า',
  ];
  for (const output of dominantLoops) {
    assert.equal(hasDominantTokenLoop(output), true, output);
  }

  const naturalOutputs = [
    'I like coffee and I like tea',
    "I mean, like, I don't know, like, maybe",
    'the cat and the dog and the bird and the fish and the mouse',
  ];
  for (const output of naturalOutputs) {
    assert.equal(hasDominantTokenLoop(output), false, output);
    const verdict = evaluateTranslationGuardrail({
      sourceText: longSource,
      outputText: output,
      targetLang: 'en',
    });
    assert.equal(verdict.ok, true, `${output}: ${JSON.stringify(verdict)}`);
  }

  for (const output of [
    'like, yeah, like, no, like, wait, like, like',
    'like, yeah, like, like, like',
  ]) {
    const verdict = evaluateTranslationGuardrail({
      sourceText: longSource,
      outputText: output,
      targetLang: 'en',
    });
    assert.equal(verdict.ok, false, output);
    assert.equal(verdict.reason, 'repetition_loop', output);
  }

  const thaiLoop = evaluateTranslationGuardrail({
    sourceText: thaiSource,
    outputText: 'แบบว่า นะ แบบว่า คือ แบบว่า ก็ แบบว่า แบบว่า',
    targetLang: 'th',
  });
  assert.equal(thaiLoop.ok, false, JSON.stringify(thaiLoop));
  assert.equal(thaiLoop.reason, 'repetition_loop');

  const faithful = evaluateTranslationGuardrail({
    sourceText: 'No, no, no!',
    outputText: 'ไม่ ไม่ ไม่!',
    targetLang: 'th',
  });
  assert.equal(faithful.ok, true, JSON.stringify(faithful));
});
