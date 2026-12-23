import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONFIDENCE_GATED_BOH_RE,
  HARD_NON_SPEECH_PHANTOM_RE,
  deloopTranscript,
  detectPrimaryLanguage,
  isConfidenceGatedPhantom,
  isForeignOrNoiseHallucination,
  isRepeatedTokenHallucinationLoop,
  isShortTurnRatePhantom,
} from './liveTranscriptLogic.ts';

test('deloopTranscript handles unspaced Thai loops, 1-4 word n-gram repeats, trailing loops, and preserves valid speech', () => {
  // Whole-utterance unspaced Thai loop -> droppedEntirely
  assert.deepEqual(deloopTranscript('ขอบคุณขอบคุณขอบคุณขอบคุณ'), {
    text: '',
    hadLoop: true,
    droppedEntirely: true,
  });
  assert.equal(isRepeatedTokenHallucinationLoop('ขอบคุณขอบคุณขอบคุณ'), true);

  // Whole-utterance 2-word n-gram loop -> droppedEntirely
  assert.deepEqual(deloopTranscript('thank you thank you thank you'), {
    text: '',
    hadLoop: true,
    droppedEntirely: true,
  });
  assert.equal(
    isRepeatedTokenHallucinationLoop('thank you thank you thank you'),
    true
  );

  // Trailing English hallucination loop after valid prefix -> preserves prefix!
  assert.deepEqual(deloopTranscript('Let us go to Siam you you you you'), {
    text: 'Let us go to Siam',
    hadLoop: true,
    droppedEntirely: false,
  });

  // Trailing unspaced Thai loop after valid prefix -> preserves prefix!
  assert.deepEqual(deloopTranscript('เดี๋ยวเจอกันนะ ขอบคุณขอบคุณขอบคุณ'), {
    text: 'เดี๋ยวเจอกันนะ',
    hadLoop: true,
    droppedEntirely: false,
  });

  // Mid-sentence n-gram loop -> collapses to single occurrence
  assert.deepEqual(deloopTranscript('I think I think I think we should go'), {
    text: 'I think we should go',
    hadLoop: true,
    droppedEntirely: false,
  });

  // Natural 2x emphasis stays completely untouched
  assert.deepEqual(deloopTranscript('Wait wait, come here'), {
    text: 'Wait wait, come here',
    hadLoop: false,
    droppedEntirely: false,
  });
  assert.deepEqual(deloopTranscript('อร่อยมากมาก'), {
    text: 'อร่อยมากมาก',
    hadLoop: false,
    droppedEntirely: false,
  });
});

test('HARD_NON_SPEECH_PHANTOM_RE drops broadcast markers unconditionally while CONFIDENCE_GATED_BOH_RE gates on calibrated confidence & duration', () => {
  assert.equal(HARD_NON_SPEECH_PHANTOM_RE.test('amara.org'), true);
  assert.equal(HARD_NON_SPEECH_PHANTOM_RE.test('Captioning by Acme'), true);
  assert.equal(HARD_NON_SPEECH_PHANTOM_RE.test('MBC 뉴스'), true);
  assert.equal(HARD_NON_SPEECH_PHANTOM_RE.test('♪ ♫'), true);

  // Unconditional markers still rejected even at 0.99 confidence
  assert.equal(
    isForeignOrNoiseHallucination('amara.org', 'en', {
      calibratedConfidence: 0.99,
      durationMs: 3000,
    }),
    true
  );

  // BoH phrases match CONFIDENCE_GATED_BOH_RE
  for (const boh of [
    'Thanks for watching!',
    'Gracias',
    'Merci',
    'See you next time.',
    'subtiitrid',
    'ขอบคุณที่รับชม',
    'จบข่าว',
    'Subscribe',
  ]) {
    assert.equal(CONFIDENCE_GATED_BOH_RE.test(boh), true, `Expected BoH match for "${boh}"`);
  }
  // Everyday English polite replies are not high-threshold BoH phantoms.
  for (const polite of ['Thank you', 'Thanks', 'You']) {
    assert.equal(
      CONFIDENCE_GATED_BOH_RE.test(polite),
      false,
      `"${polite}" must not be gated at normal confidence`
    );
  }

  // Clear high-confidence "Gracias" (0.95) survives!
  assert.equal(
    isConfidenceGatedPhantom('Gracias', { calibratedConfidence: 0.95 }),
    false
  );
  assert.equal(
    isForeignOrNoiseHallucination('Gracias', 'en', {
      calibratedConfidence: 0.95,
      durationMs: 1200,
      isAuto: true,
    }),
    false
  );

  // Low-confidence (< 0.72) BoH drops!
  assert.equal(
    isConfidenceGatedPhantom('Gracias', { calibratedConfidence: 0.62 }),
    true
  );
  assert.equal(
    isForeignOrNoiseHallucination('ขอบคุณที่รับชม', 'en', {
      calibratedConfidence: 0.6,
    }),
    true
  );

  // Clear "Thank you"/"Thanks" replies survive even short Auto Live turns; only
  // very low confidence (< 0.42) treats them as phantoms.
  for (const polite of ['Thank you', 'Thanks', 'You']) {
    assert.equal(
      isConfidenceGatedPhantom(polite, { calibratedConfidence: 0.68 }),
      false
    );
    assert.equal(
      isConfidenceGatedPhantom(polite, {
        calibratedConfidence: 0.8,
        durationMs: 1100,
        isAuto: true,
      }),
      false
    );
    assert.equal(
      isConfidenceGatedPhantom(polite, {
        calibratedConfidence: 0.35,
        durationMs: 1100,
        isAuto: true,
      }),
      true
    );
    assert.equal(isConfidenceGatedPhantom(polite), false);
  }

  // Other BoH phrases still drop on short Auto Live (< 2000ms && < 0.85).
  assert.equal(
    isConfidenceGatedPhantom('Gracias', {
      calibratedConfidence: 0.8,
      durationMs: 1100,
      isAuto: true,
    }),
    true
  );
  assert.equal(
    isConfidenceGatedPhantom('Gracias', {
      calibratedConfidence: 0.9,
      durationMs: 1100,
      isAuto: true,
    }),
    false
  );
});

test('isShortTurnRatePhantom drops < 2000ms impossible-rate bursts at low calibrated confidence without touching clear speech', () => {
  // 8 English words crammed into 600ms noise burst at 0.55 calibrated confidence -> phantom!
  assert.equal(
    isShortTurnRatePhantom(
      'Thank you so much for watching this video',
      600,
      0.55,
      'en'
    ),
    true
  );

  // Same burst at high calibrated confidence (0.88) -> survives!
  assert.equal(
    isShortTurnRatePhantom(
      'Thank you so much for watching this video',
      600,
      0.88,
      'en'
    ),
    false
  );

  // Long turn (>= 2000ms) -> never flagged as short-turn phantom
  assert.equal(
    isShortTurnRatePhantom(
      'Thank you so much for watching this video',
      2500,
      0.55,
      'en'
    ),
    false
  );

  // Impossible Thai burst: 20 Thai chars in 300ms at 0.50 confidence -> phantom!
  assert.equal(
    isShortTurnRatePhantom('ขอบคุณมากสำหรับการรับชม', 300, 0.5, 'th'),
    true
  );

  // Normal short Thai reply in 700ms at 0.65 -> survives!
  assert.equal(isShortTurnRatePhantom('หิวมากเลย', 700, 0.65, 'th'), false);

  // Short natural Thai with combining marks must count base graphemes, not raw
  // codepoints, so "ไม่เป็นไรค่ะ" is never dropped as a rate phantom.
  assert.equal(isShortTurnRatePhantom('ไม่เป็นไรค่ะ', 700, 0.65, 'th'), false);
  assert.equal(isShortTurnRatePhantom('ไม่เป็นไรค่ะ', 300, 0.5, 'th'), false);
});

test('SEA scripts and Vietnamese diacritics are flagged as foreign noise, while high-confidence names like Müller survive', () => {
  for (const foreign of [
    'ສະບາຍດີ',
    'မင်္ဂလာပါ',
    'សួស្តី',
    'བོད་སྐད',
    'Xin chào bạn',
    'Cảm ơn nhiều',
  ]) {
    assert.equal(
      isForeignOrNoiseHallucination(foreign, 'en', {
        calibratedConfidence: 0.95,
      }),
      true,
      `Expected foreign rejection for "${foreign}"`
    );
  }

  assert.equal(
    isForeignOrNoiseHallucination('Müller', 'en', {
      calibratedConfidence: 0.95,
    }),
    false
  );
  assert.equal(
    isForeignOrNoiseHallucination('Müller', 'en', {
      calibratedConfidence: 0.4,
    }),
    true
  );
});

test('detectPrimaryLanguage treats Thai-matrix speech with English loanwords as Thai for Estonian partners', () => {
  // With partnerLang 'et', English function words/loanwords must not flip Thai speech to Estonian.
  assert.equal(detectPrimaryLanguage('ไป The Mall กัน', 'et'), 'th');
  assert.equal(detectPrimaryLanguage('ไป the mall กัน', 'et'), 'th');
  assert.equal(detectPrimaryLanguage('for you นะ', 'et'), 'th');
  assert.equal(detectPrimaryLanguage('order Grab Food มั้ย', 'et'), 'th');
  // Genuine Estonian still detects as partner language.
  assert.equal(detectPrimaryLanguage('Kas sa tuled täna?', 'et'), 'et');
  assert.equal(detectPrimaryLanguage('Ma lähen koju', 'et'), 'et');
  // English partner behavior remains intact.
  assert.equal(detectPrimaryLanguage('ไป The Mall กัน', 'en'), 'th');
  assert.equal(detectPrimaryLanguage('I think we should go', 'en'), 'en');

  // Thai-matrix code-switching with expanded grammar markers (เปิด/กี่โมง)
  assert.equal(
    detectPrimaryLanguage('ร้าน Starbucks Central World เปิดกี่โมง', 'et'),
    'th'
  );
  assert.equal(
    detectPrimaryLanguage('ร้าน Starbucks Central World เปิดกี่โมง', 'en'),
    'th'
  );
});
