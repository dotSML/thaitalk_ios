import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodedBase64ByteLength,
  evaluateLiveOutputGate,
  shouldReleaseLiveOutputBuffer,
  LIVE_AUDIO_HOLD_BUDGET_MS,
  type LiveOutputGateParams,
} from './liveOutputGate.ts';

function gateParams(
  overrides: Partial<LiveOutputGateParams> & { outputText: string }
): LiveOutputGateParams {
  return {
    sourceText: 'Hello',
    targetLang: 'th',
    partnerLang: 'en',
    isFinal: true,
    ...overrides,
  };
}

test('evaluateLiveOutputGate accepts clean translations and rejects guardrail violations', () => {
  assert.equal(LIVE_AUDIO_HOLD_BUDGET_MS, 400);
  assert.deepEqual(
    evaluateLiveOutputGate(gateParams({ outputText: 'สวัสดีครับ' })),
    { ok: true }
  );

  const ratio = evaluateLiveOutputGate(
    gateParams({
      outputText:
        'ไม่เป็นไรนะ — This phrase carries a warm Thai nuance that softens the refusal and explains the cultural context at length.',
      sourceText: 'Never mind',
    })
  );
  assert.equal(ratio.ok, false);
  assert.ok(ratio.reason);

  const empty = evaluateLiveOutputGate(
    gateParams({ outputText: '   ', isFinal: false })
  );
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, 'empty_output');
});

test('evaluateLiveOutputGate rejects interpreter meta-commentary, invalid live output, echo, and stale context parrot', () => {
  const meta = evaluateLiveOutputGate(
    gateParams({
      outputText:
        '"Mino" is an affectionate term often used between couples in Thai.',
      sourceText: 'The couple smiled and talked about dinner plans.',
      targetLang: 'en',
      partnerLang: 'en',
    })
  );
  assert.equal(meta.ok, false);
  assert.equal(meta.reason, 'meta_commentary');

  const leakedDirective = evaluateLiveOutputGate(
    gateParams({
      outputText: 'tone: polite | ok',
      sourceText: '',
    })
  );
  assert.equal(leakedDirective.ok, false);
  assert.equal(leakedDirective.reason, 'invalid_live_output');

  const echo = evaluateLiveOutputGate(
    gateParams({
      outputText: 'Good morning',
      sourceText: 'Good morning',
      isFinal: false,
    })
  );
  assert.equal(echo.ok, false);
  assert.equal(echo.reason, 'echo');

  const parrot = evaluateLiveOutputGate(
    gateParams({
      outputText: 'สวัสดีตอนเช้า',
      sourceText: 'See you soon',
      recentContext: [
        {
          speaker: 'en',
          originalText: 'Good morning',
          translatedText: 'สวัสดีตอนเช้า',
        },
      ],
    })
  );
  assert.equal(parrot.ok, false);
  assert.equal(parrot.reason, 'stale_context_parrot');
});

test('shouldReleaseLiveOutputBuffer waits for validated target-language evidence', () => {
  assert.equal(
    shouldReleaseLiveOutputBuffer(
      gateParams({
        outputText: 'Sure, I can help you translate that!',
        sourceText: 'Can you help me?',
        isFinal: false,
      })
    ),
    false
  );
  assert.equal(
    shouldReleaseLiveOutputBuffer(
      gateParams({
        outputText: 'สวัสดีครับ',
        isFinal: false,
      })
    ),
    true
  );
});

test('decodedBase64ByteLength accounts for padding and payload size', () => {
  assert.equal(decodedBase64ByteLength(''), 0);
  assert.equal(decodedBase64ByteLength('QUJD'), 3);
  assert.equal(decodedBase64ByteLength('QQ=='), 1);
  assert.equal(decodedBase64ByteLength('QUI='), 2);
  assert.equal(decodedBase64ByteLength(Buffer.alloc(1000, 7).toString('base64')), 1000);
});

test('evaluateLiveOutputGate uses guardrailSourceText only for guardrail length/script checks', () => {
  const output = 'สวัสดีครับวันนี้เราจะไปกินข้าวด้วยกันที่ร้านใกล้บ้านนะครับ';
  // Long source keeps the guardrail ratio valid; the other checks still use sourceText.
  const defaultSourceVerdict = evaluateLiveOutputGate(
    gateParams({
      outputText: output,
      sourceText: 'x'.repeat(100),
      isFinal: false,
    })
  );
  assert.equal(defaultSourceVerdict.ok, true);

  // Explicit guardrailSourceText overrides only the guardrail source length,
  // turning the same output into a short-source length_ratio rejection.
  const overrideVerdict = evaluateLiveOutputGate(
    gateParams({
      outputText: output,
      sourceText: 'x'.repeat(100),
      guardrailSourceText: 'x',
      isFinal: false,
    })
  );
  assert.equal(overrideVerdict.ok, false);
  assert.equal(overrideVerdict.reason, 'length_ratio');
  assert.match(overrideVerdict.detail ?? '', /short-source expansion/);

  // A short sourceText alone is rescued by a long guardrailSourceText override.
  const rescuedVerdict = evaluateLiveOutputGate(
    gateParams({
      outputText: output,
      sourceText: 'Hi',
      guardrailSourceText: 'x'.repeat(100),
      isFinal: false,
    })
  );
  assert.equal(rescuedVerdict.ok, true);

  // Without targetLang the guardrail still runs with an empty target code
  // (so loops/glosses cannot bypass), while clean output still passes.
  const noTargetVerdict = evaluateLiveOutputGate(
    gateParams({
      outputText: 'Clean English output here',
      sourceText: '',
      guardrailSourceText: 'x',
      targetLang: undefined,
      partnerLang: 'en',
      isFinal: false,
    })
  );
  assert.equal(noTargetVerdict.ok, true);

  // The override never replaces sourceText for same-language echo detection.
  const echoUsesSourceText = evaluateLiveOutputGate(
    gateParams({
      outputText: 'Hello',
      sourceText: 'Hello',
      guardrailSourceText: 'x'.repeat(100),
      targetLang: undefined,
      partnerLang: 'en',
      isFinal: false,
    })
  );
  assert.equal(echoUsesSourceText.ok, false);
  assert.equal(echoUsesSourceText.reason, 'echo');
});

test('evaluateLiveOutputGate catches repetition loops and trailing glosses even without targetLang', () => {
  const loops = [
    'โอเค โอเค โอเค',
    'โอเค, โอเค, โอเค',
    'โอเค. โอเค. โอเค.',
    'ครับ โอเค โอเค โอเค',
    'Huh? Huh? Huh? Huh?',
    'thank you thank you thank you',
    'I am fine I am fine I am fine',
  ];
  for (const outputText of loops) {
    const verdict = evaluateLiveOutputGate(
      gateParams({
        outputText,
        sourceText: 'Okay',
        targetLang: undefined,
        partnerLang: 'en',
        isFinal: false,
      })
    );
    assert.equal(verdict.ok, false, `Expected loop rejection for ${outputText}`);
    assert.equal(verdict.reason, 'repetition_loop', outputText);
  }

  // Embedded/trailing loops are rejected by the transcript scanner even when
  // the guardrail source-exemption path would otherwise let them through.
  const embedded = evaluateLiveOutputGate(
    gateParams({
      outputText: 'ครับ โอเค โอเค โอเค',
      sourceText: 'Okay',
      targetLang: undefined,
      partnerLang: 'en',
      isFinal: false,
    })
  );
  assert.equal(embedded.ok, false);
  assert.equal(embedded.reason, 'repetition_loop');

  // A source that itself repeats 3x is allowed to translate literally.
  const sourceTriple = evaluateLiveOutputGate(
    gateParams({
      outputText: 'ไม่ ไม่ ไม่!',
      sourceText: 'No, no, no!',
      targetLang: undefined,
      partnerLang: 'en',
      isFinal: false,
    })
  );
  assert.equal(sourceTriple.ok, true, JSON.stringify(sourceTriple));

  const gloss = evaluateLiveOutputGate(
    gateParams({
      outputText: 'สวัสดีครับ (ใช้กับผู้ชาย)',
      sourceText: 'Hello there my friend',
      targetLang: undefined,
      partnerLang: 'en',
      isFinal: false,
    })
  );
  assert.equal(gloss.ok, false);
  assert.equal(gloss.reason, 'parenthetical_gloss');
});

test('shouldReleaseLiveOutputBuffer handles missing targetLang and failed gates before target-language release checks', () => {
  // No targetLang: a clean gate result releases immediately without calling shouldReleaseLiveOpeningBuffer.
  assert.equal(
    shouldReleaseLiveOutputBuffer(
      gateParams({
        outputText: 'Clean English output',
        sourceText: '',
        targetLang: undefined,
        partnerLang: 'en',
        isFinal: false,
      })
    ),
    true
  );

  // No targetLang still fails when the shared gate rejects (same-language echo here).
  assert.equal(
    shouldReleaseLiveOutputBuffer(
      gateParams({
        outputText: 'Hello',
        sourceText: 'Hello',
        targetLang: undefined,
        partnerLang: 'en',
        isFinal: false,
      })
    ),
    false
  );

  // Missing targetLang meta-commentary is rejected by the gate.
  assert.equal(
    shouldReleaseLiveOutputBuffer(
      gateParams({
        outputText: '"Mino" is an affectionate term often used between couples in Thai.',
        sourceText: 'The couple smiled.',
        targetLang: undefined,
        partnerLang: 'en',
        isFinal: false,
      })
    ),
    false
  );

  // With targetLang, a failed guardrail rejects before target-script release.
  assert.equal(
    shouldReleaseLiveOutputBuffer(
      gateParams({
        outputText: 'สวัสดีครับวันนี้เราจะไปกินข้าวด้วยกันที่ร้านใกล้บ้านนะครับ',
        sourceText: 'x'.repeat(100),
        guardrailSourceText: 'x',
        partnerLang: 'en',
        isFinal: false,
      })
    ),
    false
  );
});

test('decodedBase64ByteLength clamps malformed and excessive padding edge lengths', () => {
  const cases: Array<[string, number]> = [
    ['=', 0],
    ['==', 0],
    ['===', 0],
    ['====', 1],
    ['A', 0],
    ['AA', 1],
    ['AAA', 2],
    ['AAAA', 3],
    ['A===', 1],
    ['AA==', 1],
    ['AAA=', 2],
    ['QUJDRA==', 4],
    ['QUJDRA=', 4],
    ['QUJDRA===', 4],
    ['QUJDRA====', 5],
  ];
  for (const [base64, expected] of cases) {
    assert.equal(
      decodedBase64ByteLength(base64),
      expected,
      `unexpected decoded byte length for ${JSON.stringify(base64)}`
    );
  }
});

test('evaluateLiveOutputGate enforces strict faithful repeated-interjection exemption and transcript loop scope', () => {
  const faithfulPass = [
    ['No, no, no!', 'ไม่ ไม่ ไม่!'],
    ['No, no, no!', 'ไม่ ไม่ ไม่ ครับ'],
    ['No, no, no, no!', 'ไม่ ไม่ ไม่ ไม่!'],
    ['No, no, no!', 'ไม่ไม่ไม่'],
  ] as const;
  for (const [sourceText, outputText] of faithfulPass) {
    const verdict = evaluateLiveOutputGate(
      gateParams({
        outputText,
        sourceText,
        targetLang: 'th',
        partnerLang: 'en',
        isFinal: true,
      })
    );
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
    const verdict = evaluateLiveOutputGate(
      gateParams({
        outputText,
        sourceText,
        targetLang: sourceText ? 'th' : undefined,
        partnerLang: 'en',
        isFinal: true,
      })
    );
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

  // A looping source no longer globally skips the gate's transcript loop check.
  const nonFaithfulAgainstLoopingSource = evaluateLiveOutputGate(
    gateParams({
      outputText: 'a a a b b b',
      sourceText: 'No, no, no!',
      targetLang: undefined,
      partnerLang: 'en',
      isFinal: false,
    })
  );
  assert.equal(nonFaithfulAgainstLoopingSource.ok, false);
  assert.equal(nonFaithfulAgainstLoopingSource.reason, 'repetition_loop');
});
