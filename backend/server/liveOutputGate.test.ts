import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodedBase64ByteLength,
  evaluateLiveOutputGate,
  shouldReleaseLiveOutputBuffer,
  LIVE_AUDIO_HOLD_BUDGET_MS,
} from './liveOutputGate.ts';

test('evaluateLiveOutputGate accepts clean translations and rejects guardrail violations', () => {
  assert.equal(LIVE_AUDIO_HOLD_BUDGET_MS, 400);
  assert.deepEqual(
    evaluateLiveOutputGate({
      outputText: 'สวัสดีครับ',
      sourceText: 'Hello',
      targetLang: 'th',
      partnerLang: 'en',
      isFinal: true,
    }),
    { ok: true }
  );

  const ratio = evaluateLiveOutputGate({
    outputText:
      'ไม่เป็นไรนะ — This phrase carries a warm Thai nuance that softens the refusal and explains the cultural context at length.',
    sourceText: 'Never mind',
    targetLang: 'th',
    partnerLang: 'en',
    isFinal: true,
  });
  assert.equal(ratio.ok, false);
  assert.ok(ratio.reason);

  const empty = evaluateLiveOutputGate({
    outputText: '   ',
    sourceText: 'Hello',
    targetLang: 'th',
  });
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, 'empty_output');
});

test('evaluateLiveOutputGate rejects interpreter meta-commentary, invalid live output, echo, and stale context parrot', () => {
  const meta = evaluateLiveOutputGate({
    outputText:
      '"Mino" is an affectionate term often used between couples in Thai.',
    sourceText: 'The couple smiled and talked about dinner plans.',
    targetLang: 'en',
    partnerLang: 'en',
    isFinal: true,
  });
  assert.equal(meta.ok, false);
  assert.equal(meta.reason, 'meta_commentary');

  const leakedDirective = evaluateLiveOutputGate({
    outputText: 'tone: polite | ok',
    sourceText: '',
    targetLang: 'th',
    partnerLang: 'en',
    isFinal: true,
  });
  assert.equal(leakedDirective.ok, false);
  assert.equal(leakedDirective.reason, 'invalid_live_output');

  const echo = evaluateLiveOutputGate({
    outputText: 'Good morning',
    sourceText: 'Good morning',
    targetLang: 'th',
    partnerLang: 'en',
    isFinal: false,
  });
  assert.equal(echo.ok, false);
  assert.equal(echo.reason, 'echo');

  const parrot = evaluateLiveOutputGate({
    outputText: 'สวัสดีตอนเช้า',
    sourceText: 'See you soon',
    targetLang: 'th',
    partnerLang: 'en',
    isFinal: true,
    recentContext: [
      {
        speaker: 'en',
        originalText: 'Good morning',
        translatedText: 'สวัสดีตอนเช้า',
      },
    ],
  });
  assert.equal(parrot.ok, false);
  assert.equal(parrot.reason, 'stale_context_parrot');
});

test('shouldReleaseLiveOutputBuffer waits for validated target-language evidence', () => {
  assert.equal(
    shouldReleaseLiveOutputBuffer({
      outputText: 'Sure, I can help you translate that!',
      sourceText: 'Can you help me?',
      targetLang: 'th',
      partnerLang: 'en',
    }),
    false
  );
  assert.equal(
    shouldReleaseLiveOutputBuffer({
      outputText: 'สวัสดีครับ',
      sourceText: 'Hello',
      targetLang: 'th',
      partnerLang: 'en',
    }),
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
