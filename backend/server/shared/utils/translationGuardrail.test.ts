import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectEnglishMetaPhrase,
  evaluateTranslationGuardrail,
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
