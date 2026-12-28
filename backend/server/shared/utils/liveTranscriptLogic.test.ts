import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONFIDENCE_GATED_BOH_RE,
  HARD_NON_SPEECH_PHANTOM_RE,
  deloopTranscript,
  detectPrimaryLanguage,
  hasTranscriptRepetitionLoop,
  isConfidenceGatedPhantom,
  isForeignOrNoiseHallucination,
  isLikelyPlaybackEcho,
  isRepeatedTokenHallucinationLoop,
  isShortTurnRatePhantom,
  prepareLiveTurnCommit,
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

test('deloopTranscript enforces n-gram span boundaries, punctuation normalization, and unspaced loops', () => {
  assert.deepEqual(
    deloopTranscript(
      'alpha beta gamma delta alpha beta gamma delta alpha beta gamma delta'
    ),
    { text: '', hadLoop: true, droppedEntirely: true }
  );
  assert.deepEqual(deloopTranscript('a b c a b c'), {
    text: 'a b c a b c',
    hadLoop: false,
    droppedEntirely: false,
  });
  assert.deepEqual(
    deloopTranscript('a b c d e a b c d e a b c d e'),
    {
      text: '',
      hadLoop: true,
      droppedEntirely: true,
    }
  );
  assert.deepEqual(deloopTranscript('Thank you! thank YOU, thank you?'), {
    text: '',
    hadLoop: true,
    droppedEntirely: true,
  });
  assert.deepEqual(
    deloopTranscript(
      'ok go now x one two three four one two three four one two three four'
    ),
    { text: 'ok go now x', hadLoop: true, droppedEntirely: false }
  );
  assert.deepEqual(
    deloopTranscript('one two three four one two three four'),
    {
      text: 'one two three four one two three four',
      hadLoop: false,
      droppedEntirely: false,
    }
  );
  assert.deepEqual(deloopTranscript('hellohellohello'), {
    text: '',
    hadLoop: true,
    droppedEntirely: true,
  });
  assert.deepEqual(deloopTranscript('hellohello'), {
    text: 'hellohello',
    hadLoop: false,
    droppedEntirely: false,
  });
  assert.deepEqual(deloopTranscript('go hellohellohello now'), {
    text: 'go hello now',
    hadLoop: true,
    droppedEntirely: false,
  });
  assert.deepEqual(deloopTranscript('ไป ขอบคุณขอบคุณขอบคุณ นะ'), {
    text: 'ไป ขอบคุณ นะ',
    hadLoop: true,
    droppedEntirely: false,
  });
  assert.deepEqual(deloopTranscript('   '), {
    text: '',
    hadLoop: false,
    droppedEntirely: false,
  });
});

test('deloopTranscript catches punctuated Thai loops and 5-8 word n-gram loops while hasTranscriptRepetitionLoop detects whole and embedded loops', () => {
  assert.deepEqual(deloopTranscript('โอเค โอเค โอเค'), {
    text: '',
    hadLoop: true,
    droppedEntirely: true,
  });
  assert.deepEqual(deloopTranscript('โอเค, โอเค, โอเค'), {
    text: '',
    hadLoop: true,
    droppedEntirely: true,
  });
  assert.deepEqual(deloopTranscript('โอเค. โอเค. โอเค.'), {
    text: '',
    hadLoop: true,
    droppedEntirely: true,
  });
  assert.deepEqual(deloopTranscript('ครับ โอเค โอเค โอเค'), {
    text: 'ครับ',
    hadLoop: true,
    droppedEntirely: false,
  });
  assert.deepEqual(
    deloopTranscript(
      'one two three four five six seven eight one two three four five six seven eight one two three four five six seven eight'
    ),
    { text: '', hadLoop: true, droppedEntirely: true }
  );
  assert.deepEqual(
    deloopTranscript('ok go now a b c d e a b c d e a b c d e'),
    { text: 'ok go now', hadLoop: true, droppedEntirely: false }
  );

  for (const loop of [
    'โอเค โอเค โอเค',
    'โอเค, โอเค, โอเค',
    'โอเค. โอเค. โอเค.',
    'ครับ โอเค โอเค โอเค',
    'Huh? Huh? Huh? Huh?',
    'thank you thank you thank you',
    'I am fine I am fine I am fine',
  ]) {
    assert.equal(
      hasTranscriptRepetitionLoop(loop),
      true,
      `Expected repetition loop for ${loop}`
    );
  }
  for (const legitimate of [
    'สวัสดี สวัสดี',
    'มากๆ',
    'hellohello',
    'Clean translation only',
  ]) {
    assert.equal(
      hasTranscriptRepetitionLoop(legitimate),
      false,
      `Expected no repetition loop for ${legitimate}`
    );
  }
});

test('isConfidenceGatedPhantom enforces threshold, custom cutoff, and short-auto boundaries', () => {
  assert.equal(isConfidenceGatedPhantom('Gracias', { calibratedConfidence: 0.72 }), false);
  assert.equal(isConfidenceGatedPhantom('Gracias', { calibratedConfidence: 0.719 }), true);
  assert.equal(
    isConfidenceGatedPhantom('Gracias', {
      calibratedConfidence: 0.85,
      durationMs: 1999,
      isAuto: true,
    }),
    false
  );
  assert.equal(
    isConfidenceGatedPhantom('Gracias', {
      calibratedConfidence: 0.849,
      durationMs: 1999,
      isAuto: true,
    }),
    true
  );
  assert.equal(
    isConfidenceGatedPhantom('Gracias', {
      calibratedConfidence: 0.8,
      durationMs: 2000,
      isAuto: true,
    }),
    false
  );
  assert.equal(
    isConfidenceGatedPhantom('Gracias', {
      calibratedConfidence: 0.8,
      durationMs: 1999,
    }),
    false
  );
  assert.equal(isConfidenceGatedPhantom('Gracias', { durationMs: 1500, isAuto: true }), true);
  assert.equal(isConfidenceGatedPhantom('Gracias', {}), true);
  assert.equal(isConfidenceGatedPhantom('Gracias', { durationMs: 1500 }), true);
  assert.equal(
    isConfidenceGatedPhantom('Gracias', {
      calibratedConfidence: 0.5,
      phantomFilterConfidence: 0,
    }),
    false
  );
  assert.equal(
    isConfidenceGatedPhantom('Gracias', {
      calibratedConfidence: 0.5,
      phantomFilterConfidence: Number.NaN,
    }),
    true
  );
  assert.equal(
    isConfidenceGatedPhantom('Thank you', { calibratedConfidence: 0.42 }),
    false
  );
  assert.equal(
    isConfidenceGatedPhantom('Thank you', { calibratedConfidence: 0.419 }),
    true
  );
  assert.equal(
    isConfidenceGatedPhantom('Thank you', {
      calibratedConfidence: 0.3,
      phantomFilterConfidence: 0.3,
    }),
    false
  );
  assert.equal(
    isConfidenceGatedPhantom('Thank you', {
      calibratedConfidence: 0.299,
      phantomFilterConfidence: 0.3,
    }),
    true
  );
  assert.equal(
    isConfidenceGatedPhantom('Thank you', { durationMs: 100, isAuto: true }),
    false
  );
  assert.equal(
    isConfidenceGatedPhantom('Gracias', {
      calibratedConfidence: 0.8,
      durationMs: Number.NaN,
      isAuto: true,
    }),
    false
  );
  assert.equal(isConfidenceGatedPhantom('hello', { calibratedConfidence: 0.1 }), false);
});

test('isLikelyPlaybackEcho applies timing, compact containment, and word-overlap boundaries', () => {
  assert.equal(isLikelyPlaybackEcho('Hello', 'Hello', -1), false);
  assert.equal(isLikelyPlaybackEcho('Hello', 'Hello', 5001), false);
  assert.equal(isLikelyPlaybackEcho('Hello', 'Hello', 0), true);
  assert.equal(isLikelyPlaybackEcho('Yes', 'Oh yes', 900), true);
  assert.equal(isLikelyPlaybackEcho('Yes', 'Oh yes', 901), false);
  assert.equal(isLikelyPlaybackEcho('นะ', 'สวัสดีนะ', 2500), true);
  assert.equal(isLikelyPlaybackEcho('นะ', 'สวัสดีนะ', 2501), false);
  assert.equal(isLikelyPlaybackEcho('Coffee', 'I want coffee', 2200), true);
  assert.equal(isLikelyPlaybackEcho('Coffee', 'I want coffee', 2201), false);
  assert.equal(
    isLikelyPlaybackEcho('want coffee', 'i want coffee now', 4000),
    true
  );
  assert.equal(
    isLikelyPlaybackEcho('want coffee', 'i want coffee now', 5001),
    false
  );
  assert.equal(isLikelyPlaybackEcho('big dog bird fish', 'big dog cat', 1000), false);
  assert.equal(isLikelyPlaybackEcho('big dog bird', 'big dog cat', 1000), true);
  assert.equal(isLikelyPlaybackEcho('ไปหาเค้า', 'ไปหาเขา', 1000), true);
  assert.equal(isLikelyPlaybackEcho('ขอบคุณคับ', 'ขอบคุณครับ', 1000), true);
  assert.equal(isLikelyPlaybackEcho('ไปมั้ย', 'ไปไหม', 1000), true);
  assert.equal(isLikelyPlaybackEcho('a', 'a', 0), false);
  assert.equal(isLikelyPlaybackEcho('abc', 'ab', 0), false);
  assert.equal(isLikelyPlaybackEcho('', 'something', 0), false);
  assert.equal(isLikelyPlaybackEcho('Hello', '', 0), false);
});

test('prepareLiveTurnCommit recovers Thai prefixes, trusts authoritative codes, and rejects bad targets', () => {
  assert.deepEqual(
    prepareLiveTurnCommit({
      speaker: 'en',
      rawIn: 'Hello',
      rawOut: 'البحث عن: สวัสดีครับ',
      partnerLang: 'en',
    }),
    {
      sourceLang: 'en',
      targetLang: 'th',
      originalText: 'Hello',
      translatedText: 'สวัสดีครับ',
    }
  );
  assert.equal(
    prepareLiveTurnCommit({
      speaker: 'en',
      rawIn: 'Hello',
      rawOut: 'البحث عن: Hello',
      partnerLang: 'en',
    }),
    null
  );
  assert.equal(
    prepareLiveTurnCommit({
      speaker: 'auto',
      rawIn: 'Hello',
      rawOut: '',
      partnerLang: 'en',
    }),
    null
  );
  assert.deepEqual(
    prepareLiveTurnCommit({
      speaker: 'th',
      rawIn: 'ซื้อ iPhone',
      rawOut: 'Buy iPhone',
      partnerLang: 'en',
      sourceLang: 'th',
      targetLang: 'en',
    }),
    {
      sourceLang: 'th',
      targetLang: 'en',
      originalText: 'ซื้อ iPhone',
      translatedText: 'Buy iPhone',
    }
  );
  assert.equal(
    prepareLiveTurnCommit({
      speaker: 'en',
      rawIn: 'Hello',
      rawOut: 'Hello',
      partnerLang: 'en',
      sourceLang: 'en',
      targetLang: 'th',
    }),
    null
  );
  assert.equal(
    prepareLiveTurnCommit({
      speaker: 'auto',
      rawIn: 'Hi',
      rawOut: 'Hello',
      partnerLang: 'en',
      sourceLang: 'en',
      targetLang: 'th',
    }),
    null
  );
  assert.equal(
    prepareLiveTurnCommit({
      speaker: 'th',
      rawIn: 'สวัสดี',
      rawOut: 'สวัสดีครับ',
      partnerLang: 'en',
      sourceLang: 'th',
      targetLang: 'en',
    }),
    null
  );
});

test('deloopTranscript and hasTranscriptRepetitionLoop respect strictly faithful repeated interjections only with sourceText', () => {
  const faithful = [
    ['ไม่ ไม่ ไม่!', 'No, no, no!'],
    ['ไม่ ไม่ ไม่ ครับ', 'No, no, no!'],
    ['ไม่ ไม่ ไม่ ไม่!', 'No, no, no, no!'],
  ] as const;
  for (const [output, source] of faithful) {
    assert.deepEqual(deloopTranscript(output, source), {
      text: output,
      hadLoop: false,
      droppedEntirely: false,
    });
    assert.equal(hasTranscriptRepetitionLoop(output, source), false, output);
  }

  // Backward-compatible 1-arg calls still detect the spaced Thai triple.
  assert.deepEqual(deloopTranscript('ไม่ ไม่ ไม่!'), {
    text: '',
    hadLoop: true,
    droppedEntirely: true,
  });
  assert.equal(hasTranscriptRepetitionLoop('ไม่ ไม่ ไม่!'), true);

  // Non-matching shapes are still delooped/rejected even with a repeated source.
  assert.deepEqual(deloopTranscript('ครับ okay okay okay', 'No, no, no!'), {
    text: 'ครับ',
    hadLoop: true,
    droppedEntirely: false,
  });
  assert.equal(
    hasTranscriptRepetitionLoop('ครับ okay okay okay', 'No, no, no!'),
    true
  );
  assert.deepEqual(
    deloopTranscript('ไม่ ไม่ ไม่ ไม่ ไม่', 'No, no, no!'),
    {
      text: '',
      hadLoop: true,
      droppedEntirely: true,
    }
  );
  assert.equal(
    hasTranscriptRepetitionLoop('ไม่ ไม่ ไม่ ไม่ ไม่', 'No, no, no!'),
    true
  );
  assert.deepEqual(deloopTranscript('โอเค โอเค โอเค', 'Okay'), {
    text: '',
    hadLoop: true,
    droppedEntirely: true,
  });
  assert.deepEqual(deloopTranscript('okay okay okay', ''), {
    text: '',
    hadLoop: true,
    droppedEntirely: true,
  });
  assert.equal(hasTranscriptRepetitionLoop('okay okay okay', ''), true);

  // Unspaced Thai repeats match a repeated source and stay untouched.
  assert.deepEqual(deloopTranscript('ไม่ไม่ไม่', 'No, no, no!'), {
    text: 'ไม่ไม่ไม่',
    hadLoop: false,
    droppedEntirely: false,
  });
  assert.equal(hasTranscriptRepetitionLoop('ไม่ไม่ไม่', 'No, no, no!'), false);

  // Embedded/short-utterance faithful repeats and polite-particle repeats pass.
  const embeddedFaithful: Array<[string, string]> = [
    ['ครับ ครับ ครับ', 'Yes, yes, yes'],
    ['ใช่ใช่ใช่', 'Yes, yes, yes'],
    ['รอเดี๋ยว รอเดี๋ยว รอเดี๋ยว ฉันกำลังไป', "Wait, wait, wait, I'm coming"],
    ["No, no, no, don't go", 'ไม่ ไม่ ไม่ อย่าไป'],
  ];
  for (const [output, source] of embeddedFaithful) {
    assert.deepEqual(deloopTranscript(output, source), {
      text: output,
      hadLoop: false,
      droppedEntirely: false,
    });
    assert.equal(hasTranscriptRepetitionLoop(output, source), false, output);
  }

  // Ungrounded 3x/4x/5x Thai and Latin loops are still rejected, while an
  // accidental unspaced 2-scalar Thai triple is not flagged.
  for (const loop of [
    'ไม่ไม่ไม่',
    'ครับครับครับ',
    'นะนะนะนะ',
    'hellohellohello',
    'thank you thank you thank you',
  ]) {
    assert.equal(hasTranscriptRepetitionLoop(loop), true, loop);
  }
  assert.deepEqual(deloopTranscript('นะนะนะ'), {
    text: 'นะนะนะ',
    hadLoop: false,
    droppedEntirely: false,
  });
  assert.equal(hasTranscriptRepetitionLoop('นะนะนะ'), false);
  assert.deepEqual(deloopTranscript('วันนี้อากาศดีดีดีนะครับ'), {
    text: 'วันนี้อากาศดีดีดีนะครับ',
    hadLoop: false,
    droppedEntirely: false,
  });
  assert.equal(hasTranscriptRepetitionLoop('นะ นะ นะ'), true);
});

test('deloopTranscript and hasTranscriptRepetitionLoop catch non-consecutive dominant-token loops with backend parity', () => {
  const interleaved = 'like, yeah, like, no, like, wait, like, like';
  assert.deepEqual(deloopTranscript(interleaved), {
    text: 'like, yeah, no, wait',
    hadLoop: true,
    droppedEntirely: false,
  });
  assert.equal(hasTranscriptRepetitionLoop(interleaved), true);

  const shortDense = 'like, yeah, like, like, like';
  assert.deepEqual(deloopTranscript(shortDense), {
    text: '',
    hadLoop: true,
    droppedEntirely: true,
  });
  assert.equal(hasTranscriptRepetitionLoop(shortDense), true);

  const thaiLoop = 'แบบว่า นะ แบบว่า คือ แบบว่า ก็ แบบว่า แบบว่า';
  assert.deepEqual(deloopTranscript(thaiLoop), {
    text: 'แบบว่า นะ คือ ก็',
    hadLoop: true,
    droppedEntirely: false,
  });
  assert.equal(hasTranscriptRepetitionLoop(thaiLoop), true);

  for (const natural of [
    'I like coffee and I like tea',
    "I mean, like, I don't know, like, maybe",
    'the cat and the dog and the bird and the fish and the mouse',
  ]) {
    assert.deepEqual(deloopTranscript(natural), {
      text: natural,
      hadLoop: false,
      droppedEntirely: false,
    });
    assert.equal(hasTranscriptRepetitionLoop(natural), false, natural);
  }

  assert.deepEqual(deloopTranscript('ไม่ ไม่ ไม่!', 'No, no, no!'), {
    text: 'ไม่ ไม่ ไม่!',
    hadLoop: false,
    droppedEntirely: false,
  });
  assert.equal(
    hasTranscriptRepetitionLoop('ไม่ ไม่ ไม่!', 'No, no, no!'),
    false
  );

  // Wave 2 audit regressions: pure 2-gram loops, interleaved 2-word loops, and
  // punctuation-glued dominant loops must drop/clean identically across TS & Swift.
  assert.deepEqual(
    deloopTranscript(
      'hello world hello world hello world hello world hello world'
    ),
    { text: '', hadLoop: true, droppedEntirely: true }
  );
  assert.deepEqual(
    deloopTranscript('like, yeah, like, yeah, like, like, like'),
    { text: '', hadLoop: true, droppedEntirely: true }
  );
  assert.deepEqual(deloopTranscript('like,like,like,like,like, yeah'), {
    text: '',
    hadLoop: true,
    droppedEntirely: true,
  });
  assert.deepEqual(deloopTranscript('like—like—like—like—yeah'), {
    text: '',
    hadLoop: true,
    droppedEntirely: true,
  });
  assert.deepEqual(
    deloopTranscript('like,yeah,like,no,like,wait,like,like'),
    { text: 'like, yeah, no, wait', hadLoop: true, droppedEntirely: false }
  );
});
