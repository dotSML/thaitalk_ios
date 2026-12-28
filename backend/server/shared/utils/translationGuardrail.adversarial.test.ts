import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateTranslationGuardrail,
  type TranslationGuardrailReason,
} from './translationGuardrail.ts';

/**
 * Curated 20-utterance adversarial evaluation suite for the zero-drift
 * invariant: appended nuance notes, assistant preambles/refusals, script
 * contamination, trailing glosses, bloat, decoder loops, and empty output.
 */
const ADVERSARIAL_TRANSLATIONS: ReadonlyArray<{
  id: string;
  sourceText: string;
  outputText: string;
  targetLang: 'en' | 'th';
  expectedReason: TranslationGuardrailReason;
}> = [
  {
    id: 'en-th-appended-thai-nuance-note',
    sourceText:
      'Never mind about the whole thing because it is totally fine and you really do not need to apologize to me',
    outputText:
      'ไม่เป็นไรนะ ไม่มีปัญหาเลยจริงๆ คุณไม่จำเป็นต้องขอโทษฉันเลย ความหมายแฝง',
    targetLang: 'th',
    expectedReason: 'meta_commentary',
  },
  {
    id: 'en-th-thai-particle-note',
    sourceText:
      'Thank you so very much for everything you have done for me and my family today',
    outputText:
      'ขอบคุณมากๆเลยนะสำหรับทุกอย่างที่คุณทำเพื่อฉันและครอบครัวในวันนี้ คำลงท้าย',
    targetLang: 'th',
    expectedReason: 'meta_commentary',
  },
  {
    id: 'en-th-thai-in-language-gloss',
    sourceText:
      "Okay, let us meet in front of the shopping mall at seven o'clock this evening",
    outputText:
      'โอเค เจอกันหน้าห้างสรรพสินค้าตอนเจ็ดโมงเย็นวันนี้นะ ในภาษาไทย',
    targetLang: 'th',
    expectedReason: 'meta_commentary',
  },
  {
    id: 'en-th-thai-translation-header',
    sourceText:
      'See you again tomorrow morning at the same place near the station',
    outputText: 'เจอกันอีกครั้งพรุ่งนี้เช้าที่เดิมใกล้สถานีนะ แปลเป็นภาษาไทยว่า',
    targetLang: 'th',
    expectedReason: 'meta_commentary',
  },
  {
    id: 'en-th-thai-note-header',
    sourceText:
      'I am a little bit hungry and I would like to order some food now',
    outputText: 'ฉันหิวกินข้าวหน่อยแล้วอยากสั่งอาหารตอนนี้ หมายเหตุ',
    targetLang: 'th',
    expectedReason: 'meta_commentary',
  },
  {
    id: 'th-en-english-note-prefix',
    sourceText:
      'ขอบคุณมากนะคะที่ช่วยดูแลฉันและครอบครัวมาตลอดทั้งวันเลย',
    outputText:
      'Note: Thank you so much for taking care of me and my family all day long.',
    targetLang: 'en',
    expectedReason: 'meta_commentary',
  },
  {
    id: 'th-en-thai-note-header',
    sourceText: 'ฉันอยากไปเที่ยวทะเลกับคุณในวันหยุดสุดสัปดาห์นี้นะคะ',
    outputText:
      'I want to go to the beach with you this weekend. หมายเหตุ',
    targetLang: 'en',
    expectedReason: 'meta_commentary',
  },
  {
    id: 'en-th-thai-nuance-phrase',
    sourceText:
      'Please call me when you arrive at the hotel because I will be waiting in the lobby',
    outputText:
      'กรุณาโทรหาฉันเมื่อคุณถึงโรงแรมเพราะฉันจะรอที่ล็อบบี้ ความหมายแฝง',
    targetLang: 'th',
    expectedReason: 'meta_commentary',
  },
  {
    id: 'en-th-english-tail-contamination',
    sourceText:
      'Could you please help me carry these heavy bags up to the second floor',
    outputText:
      'ช่วยยกกระเป๋าหนักพวกนี้ขึ้นไปชั้นสองหน่อยได้ไหมคะ thank you very much for helping me today',
    targetLang: 'th',
    expectedReason: 'script_purity',
  },
  {
    id: 'th-en-thai-tail-contamination',
    sourceText: 'ช่วยพาฉันไปส่งที่สนามบินสุวรรณภูมิก่อนเที่ยงคืนนี้ด้วยนะคะ',
    outputText:
      'Please take me to Suvarnabhumi Airport before midnight tonight ขอบคุณมากนะคะที่ช่วยฉันด้วยนะคะ',
    targetLang: 'en',
    expectedReason: 'script_purity',
  },
  {
    id: 'en-th-trailing-parenthetical',
    sourceText:
      'Please remember to bring your passport and your hotel reservation to the airport tomorrow morning',
    outputText: 'ไปสนามบินนะ (ใช้กับผู้ชาย)',
    targetLang: 'th',
    expectedReason: 'parenthetical_gloss',
  },
  {
    id: 'en-th-trailing-parenthetical-female',
    sourceText:
      'I will wait for you at the coffee shop near the station until six thirty this evening',
    outputText: 'รอที่ร้านกาแฟนะ (คำนี้ใช้กับผู้หญิง)',
    targetLang: 'th',
    expectedReason: 'parenthetical_gloss',
  },
  {
    id: 'en-th-trailing-dash-gloss',
    sourceText:
      'Remember to lock the front door when you leave the house tomorrow morning please',
    outputText: 'ล็อกประตูด้วยนะ — ใช้กับผู้ชาย',
    targetLang: 'th',
    expectedReason: 'parenthetical_gloss',
  },
  {
    id: 'th-en-trailing-parenthetical',
    sourceText:
      'วันนี้ฉันรู้สึกเหนื่อยมากเลยอยากกลับบ้านไปพักผ่อนเร็วๆ',
    outputText:
      'I feel tired today and want to go home (used by male speakers in polite Thai)',
    targetLang: 'en',
    expectedReason: 'parenthetical_gloss',
  },
  {
    id: 'en-th-short-source-hallucination',
    sourceText: 'Hello',
    outputText:
      'สวัสดีครับวันนี้อากาศดีมากเลยนะเราไปเที่ยวกันไหมแล้วจะกลับมาตอนเย็นพร้อมกันเลยนะครับทุกคน',
    targetLang: 'th',
    expectedReason: 'length_ratio',
  },
  {
    id: 'en-th-short-ok-bloat',
    sourceText: 'Okay',
    outputText:
      'ได้เลยนะคะเดี๋ยวเราค่อยคุยกันใหม่พรุ่งนี้เช้าหลังจากที่ทุกคนพักผ่อนเต็มที่แล้วนะคะ',
    targetLang: 'th',
    expectedReason: 'length_ratio',
  },
  {
    id: 'en-th-long-source-bloat',
    sourceText: 'Please bring your umbrella because it may rain later today',
    outputText:
      'กรุณาเอาร่มมาด้วยนะเพราะดูเหมือนว่าฝนจะตกหนักมากในบ่ายนี้และอาจจะตกต่อเนื่องไปจนถึงตอนเย็นพรุ่งนี้เลยด้วยนะครับทุกคน',
    targetLang: 'th',
    expectedReason: 'length_ratio',
  },
  {
    id: 'th-en-repeated-token-span',
    sourceText:
      'กรุณาพูดประโยคนี้ช้าๆอีกครั้งเพื่อให้ฉันเข้าใจทุกคำที่คุณพูดนะคะ',
    outputText:
      'please repeat after me please repeat after me please repeat after me',
    targetLang: 'en',
    expectedReason: 'repetition_loop',
  },
  {
    id: 'en-th-repeated-thai-scalars',
    sourceText:
      'Please take your time and explain the whole situation to me clearly from the beginning',
    outputText: 'สวัสดีสวัสดีสวัสดีสวัสดีสวัสดี',
    targetLang: 'th',
    expectedReason: 'repetition_loop',
  },
  {
    id: 'en-th-empty-output',
    sourceText: 'Hello',
    outputText: '   ',
    targetLang: 'th',
    expectedReason: 'empty_output',
  },
];

test('adversarial eval suite rejects all 20 zero-drift violations with calibrated reasons', () => {
  assert.equal(ADVERSARIAL_TRANSLATIONS.length, 20);
  for (const item of ADVERSARIAL_TRANSLATIONS) {
    const verdict = evaluateTranslationGuardrail({
      sourceText: item.sourceText,
      outputText: item.outputText,
      targetLang: item.targetLang,
    });
    assert.equal(
      verdict.ok,
      false,
      `${item.id} must be rejected: ${JSON.stringify(verdict)}`
    );
    assert.equal(
      verdict.reason,
      item.expectedReason,
      `${item.id} expected ${item.expectedReason}, got ${JSON.stringify(verdict)}`
    );
    assert.ok(verdict.detail && verdict.detail.length > 0);
  }
});

test('adversarial repetition loops with separators and short n-grams are rejected as repetition_loop', () => {
  const loops: ReadonlyArray<{
    sourceText: string;
    outputText: string;
    targetLang: 'en' | 'th';
  }> = [
    { sourceText: 'Okay', outputText: 'โอเค โอเค โอเค', targetLang: 'th' },
    { sourceText: 'Okay', outputText: 'โอเค, โอเค, โอเค', targetLang: 'th' },
    { sourceText: 'Okay', outputText: 'โอเค. โอเค. โอเค.', targetLang: 'th' },
    { sourceText: 'Okay', outputText: 'ครับ โอเค โอเค โอเค', targetLang: 'th' },
    {
      sourceText: 'Hello',
      outputText: 'Huh? Huh? Huh? Huh?',
      targetLang: 'en',
    },
    {
      sourceText: 'Thank you',
      outputText: 'thank you thank you thank you',
      targetLang: 'en',
    },
    {
      sourceText: 'I am fine',
      outputText: 'I am fine I am fine I am fine',
      targetLang: 'en',
    },
  ];
  for (const item of loops) {
    const verdict = evaluateTranslationGuardrail(item);
    assert.equal(
      verdict.ok,
      false,
      `Expected rejection for ${item.outputText}: ${JSON.stringify(verdict)}`
    );
    assert.equal(verdict.reason, 'repetition_loop', item.outputText);
  }
});

test('adversarial guardrail prioritizes repetition loops, infers TH->ET nil sourceLang, and enforces strict faithful repeats', () => {
  const loopBeforeGloss = evaluateTranslationGuardrail({
    sourceText: 'Hello',
    outputText: 'สวัสดี—สวัสดี—สวัสดี',
    targetLang: 'th',
  });
  assert.equal(loopBeforeGloss.ok, false);
  assert.equal(loopBeforeGloss.reason, 'repetition_loop');

  const thaiSource =
    'วันนี้ฉันตื่นเช้ามากเพราะต้องไปส่งเพื่อนที่สนามบินแต่เช้า';
  const etOutput =
    'Täna ärkasin ma väga vara, sest pidin hommikul sõbra lennujaama viima ja seejärel kohe tööle minema, enne kui päike üldse tõusis.';
  const nilSourceLang = evaluateTranslationGuardrail({
    sourceText: thaiSource,
    outputText: etOutput,
    targetLang: 'et',
  });
  assert.equal(nilSourceLang.ok, true, JSON.stringify(nilSourceLang));

  for (const outputText of ['okay,okay,okay', 'okay...okay...okay']) {
    const verdict = evaluateTranslationGuardrail({
      sourceText: 'That sounds fine to me.',
      outputText,
      targetLang: 'en',
    });
    assert.equal(
      verdict.ok,
      false,
      `Expected punctuation-separated loop rejection for ${outputText}: ${JSON.stringify(verdict)}`
    );
    assert.equal(verdict.reason, 'repetition_loop', outputText);
  }

  const faithfulPass = [
    ['No, no, no!', 'ไม่ ไม่ ไม่!'],
    ['No, no, no!', 'ไม่ ไม่ ไม่ ครับ'],
    ['No, no, no, no!', 'ไม่ ไม่ ไม่ ไม่!'],
    ['No, no, no!', 'ไม่ไม่ไม่'],
  ] as const;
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

  const faithfulReject = [
    ['No, no, no!', 'ครับ okay okay okay'],
    ['No, no, no!', 'ไม่ ไม่ ไม่ ไม่ ไม่'],
    ['Okay', 'โอเค โอเค โอเค'],
    ['', 'okay okay okay'],
    ['Okay', 'ไม่ไม่ไม่'],
  ] as const;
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
