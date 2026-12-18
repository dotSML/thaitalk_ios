import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatLiveSettingsFull,
  formatLiveSettingsSummary,
  formatRecordingDuration,
  getGatheringSpeakerPalette,
  getNextToneRegister,
  getSpeakerGenderLabel,
  getSpineLabels,
  needsSpaceBetweenCommittedAndProvisional,
  resolveAutoLiveSpeakerLang,
  resolveChessClockState,
  resolveDefaultSwappedFromLocales,
  resolvePaneContent,
  resolvePaneOrder,
  resolveViewedTurn,
  segmentTextWithUncertainSpans,
  selectPrimaryHealthBanner,
  shouldCommitManualHoldRelease,
  shouldCommitOnPointerRelease,
  pickLiveTranscriptForPane,
} from './faceToFaceLogic.ts';
import type {
  ConversationTurn,
  LiveDiagnosticsState,
  UncertainSpan,
} from '../types/translator.ts';

const SAMPLE_TURN: ConversationTurn = {
  id: 't1',
  speaker: 'en',
  sourceLang: 'en',
  targetLang: 'th',
  originalText: 'Have you eaten yet?',
  translatedText: 'กินข้าวหรือยังคะ',
  phonetic: 'gin kâao rěu yang khá',
  alternatives: [],
  tone: 'couple',
  timestamp: 1700000000000,
  audioDataUrl: 'data:audio/wav;base64,AAA',
};

test('getNextToneRegister cycles cleanly through couple -> casual -> polite -> couple', () => {
  assert.equal(getNextToneRegister('couple'), 'casual');
  assert.equal(getNextToneRegister('casual'), 'polite');
  assert.equal(getNextToneRegister('polite'), 'couple');
});

test('resolvePaneOrder defaults to Thai top/left and English bottom/right, and flips when swapped', () => {
  assert.deepEqual(resolvePaneOrder(false), {
    firstPaneLang: 'th',
    secondPaneLang: 'en',
  });
  assert.deepEqual(resolvePaneOrder(true), {
    firstPaneLang: 'en',
    secondPaneLang: 'th',
  });
});

test('resolvePaneContent shows translated Thai on Thai pane and English + phonetics on English pane', () => {
  const thPane = resolvePaneContent({
    paneLang: 'th',
    latestTurn: SAMPLE_TURN,
    liveTranscript: null,
    activeSpeaker: null,
  });
  assert.ok(thPane);
  assert.equal(thPane.primaryText, 'กินข้าวหรือยังคะ');
  assert.equal(thPane.secondaryText, 'Have you eaten yet?');
  assert.equal(thPane.phonetic, '');
  assert.equal(thPane.cachedAudioUrl, 'data:audio/wav;base64,AAA');

  const enPane = resolvePaneContent({
    paneLang: 'en',
    latestTurn: SAMPLE_TURN,
    liveTranscript: null,
    activeSpeaker: null,
  });
  assert.ok(enPane);
  assert.equal(enPane.primaryText, 'Have you eaten yet?');
  assert.equal(enPane.secondaryText, 'กินข้าวหรือยังคะ');
  assert.equal(enPane.phonetic, 'gin kâao rěu yang khá');
});

test('resolvePaneContent prioritizes live streaming transcript when active', () => {
  const liveTh = resolvePaneContent({
    paneLang: 'th',
    latestTurn: SAMPLE_TURN,
    liveTranscript: { input: 'I miss you', output: 'คิดถึงนะ' },
    activeSpeaker: 'en',
  });
  assert.ok(liveTh);
  assert.equal(liveTh.isLivePreview, true);
  assert.equal(liveTh.primaryText, 'คิดถึงนะ');
  assert.equal(liveTh.secondaryText, 'I miss you');

  const liveEn = resolvePaneContent({
    paneLang: 'en',
    latestTurn: SAMPLE_TURN,
    liveTranscript: { input: 'I miss you', output: 'คิดถึงนะ' },
    activeSpeaker: 'en',
  });
  assert.ok(liveEn);
  assert.equal(liveEn.primaryText, 'I miss you');
  assert.equal(liveEn.secondaryText, 'คิดถึงนะ');
});

test('resolveChessClockState tracks recording, partner-recording, translating, and turn handoff', () => {
  // Initial ready state
  assert.equal(
    resolveChessClockState({
      paneLang: 'en',
      activeSpeaker: null,
      isRecording: false,
      isStreamingLive: false,
      isTranslating: false,
      latestTurn: null,
    }),
    'ready'
  );

  // English partner is actively recording -> EN sees recording, TH sees partner-recording
  assert.equal(
    resolveChessClockState({
      paneLang: 'en',
      activeSpeaker: 'en',
      isRecording: true,
      isStreamingLive: false,
      isTranslating: false,
      latestTurn: null,
    }),
    'recording'
  );
  assert.equal(
    resolveChessClockState({
      paneLang: 'th',
      activeSpeaker: 'en',
      isRecording: true,
      isStreamingLive: false,
      isTranslating: false,
      latestTurn: null,
    }),
    'partner-recording'
  );

  // After EN finishes a turn -> chess clock passes to TH ("your-turn") while EN is "waiting"
  assert.equal(
    resolveChessClockState({
      paneLang: 'th',
      activeSpeaker: null,
      isRecording: false,
      isStreamingLive: false,
      isTranslating: false,
      latestTurn: SAMPLE_TURN,
    }),
    'your-turn'
  );
  assert.equal(
    resolveChessClockState({
      paneLang: 'en',
      activeSpeaker: null,
      isRecording: false,
      isStreamingLive: false,
      isTranslating: false,
      latestTurn: SAMPLE_TURN,
    }),
    'waiting'
  );

  // Auto Live mode
  assert.equal(
    resolveChessClockState({
      paneLang: 'en',
      activeSpeaker: 'auto',
      isRecording: false,
      isStreamingLive: true,
      liveState: 'listening',
      isTranslating: false,
      latestTurn: SAMPLE_TURN,
    }),
    'auto-live'
  );

  // Manual Gemini Live Chess-Clock turn: listening -> recording / partner-recording
  assert.equal(
    resolveChessClockState({
      paneLang: 'en',
      activeSpeaker: 'en',
      isRecording: false,
      isStreamingLive: true,
      liveState: 'listening',
      isTranslating: false,
      latestTurn: null,
    }),
    'recording'
  );
  assert.equal(
    resolveChessClockState({
      paneLang: 'th',
      activeSpeaker: 'en',
      isRecording: false,
      isStreamingLive: true,
      liveState: 'listening',
      isTranslating: false,
      latestTurn: null,
    }),
    'partner-recording'
  );

  // Manual Gemini Live Chess-Clock turn after tapping Done -> translating / speaking
  assert.equal(
    resolveChessClockState({
      paneLang: 'en',
      activeSpeaker: 'en',
      isRecording: false,
      isStreamingLive: true,
      liveState: 'translating',
      isTranslating: false,
      latestTurn: null,
    }),
    'translating'
  );
  assert.equal(
    resolveChessClockState({
      paneLang: 'th',
      activeSpeaker: 'en',
      isRecording: false,
      isStreamingLive: true,
      liveState: 'speaking',
      isTranslating: false,
      latestTurn: null,
    }),
    'translating'
  );
});

test('formatRecordingDuration formats seconds as M:SS', () => {
  assert.equal(formatRecordingDuration(0), '0:00');
  assert.equal(formatRecordingDuration(4), '0:04');
  assert.equal(formatRecordingDuration(65), '1:05');
  assert.equal(formatRecordingDuration(-3), '0:00');
});

test('resolveDefaultSwappedFromLocales puts Thai at bottom upright when primary locale is Thai', () => {
  assert.equal(resolveDefaultSwappedFromLocales(['th-TH', 'en-US']), true);
  assert.equal(resolveDefaultSwappedFromLocales(['th']), true);
  assert.equal(resolveDefaultSwappedFromLocales(['en-US', 'th-TH']), false);
  assert.equal(resolveDefaultSwappedFromLocales(['en-GB']), false);
  assert.equal(resolveDefaultSwappedFromLocales([]), false);
});

test('getSpeakerGenderLabel adapts to male, female, and neutral speakers on either side', () => {
  assert.equal(getSpeakerGenderLabel('female', 'en').short, 'Female · ค่ะ');
  assert.equal(getSpeakerGenderLabel('male', 'th').short, 'ชาย · ครับ');
  assert.equal(getSpeakerGenderLabel('neutral', 'et').short, 'Neutraalne');
});

test('resolveViewedTurn steps cleanly across conversation history and clamps bounds', () => {
  const turns: ConversationTurn[] = [
    SAMPLE_TURN,
    { ...SAMPLE_TURN, id: 't2', originalText: 'Second turn' },
    { ...SAMPLE_TURN, id: 't3', originalText: 'Third turn' },
  ];

  const latest = resolveViewedTurn(turns, null);
  assert.equal(latest.activeIndex, 2);
  assert.equal(latest.isViewingLatest, true);
  assert.equal(latest.previousTurn?.id, 't2');

  const first = resolveViewedTurn(turns, 0);
  assert.equal(first.activeIndex, 0);
  assert.equal(first.isViewingLatest, false);
  assert.equal(first.previousTurn, null);
});

test('shouldCommitOnPointerRelease distinguishes quick tap-to-latch from hold-to-talk', () => {
  assert.equal(shouldCommitOnPointerRelease(180, false), false);
  assert.equal(shouldCommitOnPointerRelease(750, false), true);
  assert.equal(shouldCommitOnPointerRelease(900, true), false);
});

test('resolvePaneContent preserves speakerOrigin and exposes up to 2 target alternatives', () => {
  const turnWithAlts: ConversationTurn = {
    ...SAMPLE_TURN,
    speaker: 'en',
    alternatives: ['ทานข้าวหรือยังคะ', 'กินอะไรหรือยัง', 'หิวไหมคะ'],
  };
  const thPane = resolvePaneContent({
    paneLang: 'th',
    latestTurn: turnWithAlts,
    liveTranscript: null,
    activeSpeaker: null,
  });
  assert.ok(thPane);
  assert.equal(thPane.speakerOrigin, 'en');
  assert.deepEqual(thPane.alternatives, [
    'ทานข้าวหรือยังคะ',
    'กินอะไรหรือยัง',
  ]);

  // Regression: legacy localStorage turns missing alternatives/phonetic must never throw
  const legacyTurn = {
    id: 'legacy-1',
    speaker: 'en',
    sourceLang: 'en',
    targetLang: 'th',
    originalText: 'Hello',
    translatedText: 'สวัสดีครับ',
    tone: 'polite',
    timestamp: 1700000000000,
  } as unknown as ConversationTurn;

  const safeThPane = resolvePaneContent({
    paneLang: 'th',
    latestTurn: legacyTurn,
    liveTranscript: null,
    activeSpeaker: null,
  });
  assert.ok(safeThPane);
  assert.equal(safeThPane.primaryText, 'สวัสดีครับ');
  assert.deepEqual(safeThPane.alternatives, []);

  const safeEnPane = resolvePaneContent({
    paneLang: 'en',
    latestTurn: legacyTurn,
    liveTranscript: null,
    activeSpeaker: null,
  });
  assert.ok(safeEnPane);
  assert.equal(safeEnPane.phonetic, '');
});

test('getSpineLabels localizes center buttons to main bottom speaker language when swapped', () => {
  const enOrder = resolvePaneOrder(false);
  assert.equal(enOrder.secondPaneLang, 'en');
  const enSpine = getSpineLabels({
    mainLang: enOrder.secondPaneLang,
    tone: 'couple',
    isAutoLiveActive: false,
    isLiveMuted: false,
    voiceEnabled: true,
    isSideBySide: false,
    darkMode: false,
  });
  assert.equal(enSpine.tonePrimary, 'Couple');
  assert.equal(enSpine.toneSecondary, 'แฟน');
  assert.equal(enSpine.clearLabel, 'Clear');
  assert.equal(enSpine.autoLiveIdle, 'Live');
  assert.equal(enSpine.voiceLabel, 'Voice On');
  assert.equal(enSpine.layoutSideBySideLabel, 'Side-by-Side');
  assert.equal(enSpine.walkieLabel, '2-Phone');
  assert.match(enSpine.walkieAria, /Walkie-Talkie/);
  assert.equal(enSpine.themeAria, 'Switch to Dark Mode');

  const thOrder = resolvePaneOrder(true);
  assert.equal(thOrder.secondPaneLang, 'th');
  const thSpine = getSpineLabels({
    mainLang: thOrder.secondPaneLang,
    tone: 'casual',
    isAutoLiveActive: false,
    isLiveMuted: false,
    voiceEnabled: false,
    isSideBySide: false,
    darkMode: true,
  });
  assert.equal(thSpine.tonePrimary, 'กันเอง');
  assert.equal(thSpine.toneSecondary, 'Casual');
  assert.equal(thSpine.clearLabel, 'ล้าง');
  assert.equal(thSpine.autoLiveIdle, 'แปลสด');
  assert.equal(thSpine.autoLiveStop, 'หยุด');
  assert.equal(thSpine.voiceLabel, 'เฉพาะข้อความ');
  assert.equal(thSpine.layoutSideBySideLabel, 'นั่งข้างกัน');
  assert.equal(thSpine.walkieLabel, '2 เครื่อง');
  assert.match(thSpine.walkieAria, /2 เครื่อง/);
  assert.equal(thSpine.themeAria, 'เปลี่ยนเป็นโหมดสว่าง');
  assert.equal(thSpine.dismissErrorLabel, 'ปิด');

  const etOrder = resolvePaneOrder(false, 'et');
  assert.equal(etOrder.firstPaneLang, 'th');
  assert.equal(etOrder.secondPaneLang, 'et');
  assert.equal(getSpeakerGenderLabel('male', 'et').short, 'Mees · ครับ');

  const etSpine = getSpineLabels({
    mainLang: etOrder.secondPaneLang,
    tone: 'couple',
    isAutoLiveActive: false,
    isLiveMuted: false,
    voiceEnabled: true,
    isSideBySide: false,
    darkMode: false,
  });
  assert.equal(etSpine.tonePrimary, 'Paar');
  assert.equal(etSpine.autoLiveIdle, 'Otse');
  assert.equal(etSpine.clearLabel, 'Puhasta');
  assert.equal(etSpine.walkieLabel, '2-Tel');
});

test('Auto Live routes live streaming subtitles to the matching language pane for EN<->TH and ET<->TH', () => {
  // 1. English speaker talking while Thai translation streams in
  assert.equal(
    resolveAutoLiveSpeakerLang(
      { input: 'Are you hungry?', output: 'หิวหรือยังนะ' },
      'en'
    ),
    'en'
  );
  const enSpeakingEnPane = resolvePaneContent({
    paneLang: 'en',
    latestTurn: null,
    liveTranscript: { input: 'Are you hungry?', output: 'หิวหรือยังนะ' },
    activeSpeaker: 'auto',
    partnerLang: 'en',
  });
  const enSpeakingThPane = resolvePaneContent({
    paneLang: 'th',
    latestTurn: null,
    liveTranscript: { input: 'Are you hungry?', output: 'หิวหรือยังนะ' },
    activeSpeaker: 'auto',
    partnerLang: 'en',
  });
  assert.equal(enSpeakingEnPane?.primaryText, 'Are you hungry?');
  assert.equal(enSpeakingEnPane?.liveRole, 'speaking');
  assert.equal(enSpeakingThPane?.primaryText, 'หิวหรือยังนะ');
  assert.equal(enSpeakingThPane?.secondaryText, 'Are you hungry?');
  assert.equal(enSpeakingThPane?.liveRole, 'receiving');

  // 2. Thai speaker talking BEFORE English translation arrives -> Thai pane shows Thai, English pane waits cleanly without flashing Thai as giant primary text!
  assert.equal(
    resolveAutoLiveSpeakerLang(
      { input: 'หิวแล้วไปกินข้าวกัน', output: '' },
      'en'
    ),
    'th'
  );
  const thEarlyThPane = resolvePaneContent({
    paneLang: 'th',
    latestTurn: null,
    liveTranscript: { input: 'หิวแล้วไปกินข้าวกัน', output: '' },
    activeSpeaker: 'auto',
    partnerLang: 'en',
  });
  const thEarlyEnPane = resolvePaneContent({
    paneLang: 'en',
    latestTurn: null,
    liveTranscript: { input: 'หิวแล้วไปกินข้าวกัน', output: '' },
    activeSpeaker: 'auto',
    partnerLang: 'en',
  });
  assert.equal(thEarlyThPane?.primaryText, 'หิวแล้วไปกินข้าวกัน');
  assert.equal(thEarlyThPane?.liveRole, 'speaking');
  assert.equal(thEarlyEnPane?.primaryText, '');
  assert.equal(thEarlyEnPane?.secondaryText, 'หิวแล้วไปกินข้าวกัน');
  assert.equal(thEarlyEnPane?.liveRole, 'receiving');

  // 3. Estonian <-> Thai Auto Live routing
  assert.equal(
    resolveAutoLiveSpeakerLang(
      { input: 'Kas sa oled juba söönud?', output: 'กินข้าวหรือยัง' },
      'et'
    ),
    'et'
  );
  const etSpeakingEtPane = resolvePaneContent({
    paneLang: 'et',
    latestTurn: null,
    liveTranscript: {
      input: 'Kas sa oled juba söönud?',
      output: 'กินข้าวหรือยัง',
    },
    activeSpeaker: 'auto',
    partnerLang: 'et',
  });
  const etSpeakingThPane = resolvePaneContent({
    paneLang: 'th',
    latestTurn: null,
    liveTranscript: {
      input: 'Kas sa oled juba söönud?',
      output: 'กินข้าวหรือยัง',
    },
    activeSpeaker: 'auto',
    partnerLang: 'et',
  });
  assert.equal(etSpeakingEtPane?.primaryText, 'Kas sa oled juba söönud?');
  assert.equal(etSpeakingEtPane?.liveRole, 'speaking');
  assert.equal(etSpeakingThPane?.primaryText, 'กินข้าวหรือยัง');
  assert.equal(etSpeakingThPane?.liveRole, 'receiving');

  // 4. Empty live transcript returns null speaker
  assert.equal(
    resolveAutoLiveSpeakerLang({ input: '', output: '' }, 'en'),
    null
  );
  assert.equal(resolveAutoLiveSpeakerLang(null, 'et'), null);
});




test('pickLiveTranscriptForPane shows each partner their own relevant turn during full-duplex cross-talk', () => {
  const enTurn = { turnId: 1, input: 'Do you want coffee?', output: '' };
  const thTurn = { turnId: 2, input: 'ไปกินข้าวกัน', output: '' };

  // Both talking, nothing translated yet -> each pane shows its own speaker's live words
  assert.deepEqual(
    pickLiveTranscriptForPane({ paneLang: 'en', liveTranscripts: [enTurn, thTurn], fallback: null }),
    { input: enTurn.input, output: '' }
  );
  assert.deepEqual(
    pickLiveTranscriptForPane({ paneLang: 'th', liveTranscripts: [enTurn, thTurn], fallback: null }),
    { input: thTurn.input, output: '' }
  );

  // English turn's Thai translation streams in -> Thai pane switches to reading it
  const enTranslated = { ...enTurn, output: 'อยากกินกาแฟไหม' };
  assert.deepEqual(
    pickLiveTranscriptForPane({
      paneLang: 'th',
      liveTranscripts: [enTranslated, thTurn],
      fallback: null,
    }),
    { input: enTranslated.input, output: enTranslated.output }
  );
  // ...while the English pane keeps showing its own live words until the Thai turn is translated
  assert.deepEqual(
    pickLiveTranscriptForPane({
      paneLang: 'en',
      liveTranscripts: [enTranslated, thTurn],
      fallback: null,
    }),
    { input: enTurn.input, output: enTranslated.output }
  );

  // Estonian partner collapses onto the partner-language pane
  const etTurn = { turnId: 3, input: 'Kas sa tahad kohvi?', output: '' };
  assert.deepEqual(
    pickLiveTranscriptForPane({
      paneLang: 'et',
      liveTranscripts: [etTurn, thTurn],
      fallback: null,
      partnerLang: 'et',
    }),
    { input: etTurn.input, output: '' }
  );

  // Single turn / no list -> unchanged legacy behaviour
  const fallback = { input: 'x', output: 'y' };
  assert.equal(
    pickLiveTranscriptForPane({ paneLang: 'en', liveTranscripts: [], fallback }),
    fallback
  );
  assert.deepEqual(
    pickLiveTranscriptForPane({ paneLang: 'th', liveTranscripts: [enTurn], fallback }),
    { input: enTurn.input, output: '' }
  );
});

test('shouldCommitManualHoldRelease commits hold-to-talk release during both connecting and listening', () => {
  // Hold-to-talk released while session is still connecting (Soniox/WS handshake in flight)
  assert.equal(
    shouldCommitManualHoldRelease({
      pressDurationMs: 750,
      wasAlreadyCapturingOnPress: false,
      isThisMicActive: true,
      liveState: 'connecting',
    }),
    true
  );
  // Hold-to-talk released once listening
  assert.equal(
    shouldCommitManualHoldRelease({
      pressDurationMs: 800,
      wasAlreadyCapturingOnPress: false,
      isThisMicActive: true,
      liveState: 'listening',
    }),
    true
  );
  // Quick tap stays latched in tap-to-toggle mode
  assert.equal(
    shouldCommitManualHoldRelease({
      pressDurationMs: 220,
      wasAlreadyCapturingOnPress: false,
      isThisMicActive: true,
      liveState: 'connecting',
    }),
    false
  );
  // Already capturing on pointerdown (second tap to finish) does not double-commit on release
  assert.equal(
    shouldCommitManualHoldRelease({
      pressDurationMs: 900,
      wasAlreadyCapturingOnPress: true,
      isThisMicActive: true,
      liveState: 'listening',
    }),
    false
  );
  // Already translating or speaking does not re-trigger finish on release
  assert.equal(
    shouldCommitManualHoldRelease({
      pressDurationMs: 900,
      wasAlreadyCapturingOnPress: false,
      isThisMicActive: true,
      liveState: 'translating',
    }),
    false
  );
  assert.equal(
    shouldCommitManualHoldRelease({
      pressDurationMs: 900,
      wasAlreadyCapturingOnPress: false,
      isThisMicActive: false,
      liveState: 'listening',
    }),
    false
  );
});

test('getSpineLabels localizes Estonian secondary tone & Gathering labels, and resolvePaneContent handles null activeSpeaker & NaN guards', () => {
  const thWithEt = getSpineLabels({
    mainLang: 'th',
    partnerLang: 'et',
    tone: 'couple',
    isAutoLiveActive: false,
    isLiveMuted: false,
    voiceEnabled: true,
    isSideBySide: false,
    darkMode: false,
  });
  assert.equal(thWithEt.toneSecondary, 'Paar');
  assert.match(thWithEt.toneTitle, /Paar/);
  assert.equal(thWithEt.gatheringLabel, 'วงสนทนา');
  assert.match(thWithEt.gatheringTitle, /วงสนทนา/);

  const etSpine = getSpineLabels({
    mainLang: 'et',
    partnerLang: 'et',
    tone: 'polite',
    isAutoLiveActive: false,
    isLiveMuted: false,
    voiceEnabled: true,
    isSideBySide: false,
    darkMode: false,
  });
  assert.equal(etSpine.gatheringLabel, 'Seltskond');
  assert.doesNotMatch(etSpine.gatheringAria, /\bPro\b/);
  assert.doesNotMatch(etSpine.gatheringTitle, /\bPro\b/);
  assert.match(etSpine.gatheringAria, /seltskonnarežiim/i);

  const enSpine = getSpineLabels({
    mainLang: 'en',
    partnerLang: 'en',
    tone: 'couple',
    isAutoLiveActive: false,
    isLiveMuted: false,
    voiceEnabled: true,
    isSideBySide: false,
    darkMode: false,
  });
  assert.equal(enSpine.gatheringLabel, 'Gathering');
  assert.equal(
    enSpine.gatheringTitle,
    'Gathering Mode — Multi-Speaker Live Translation'
  );
  assert.doesNotMatch(enSpine.gatheringAria, /\bPro\b/);
  assert.doesNotMatch(thWithEt.gatheringAria, /โปร/);
  assert.doesNotMatch(thWithEt.gatheringTitle, /โปร/);

  // resolvePaneContent with activeSpeaker: null resolves via auto and sets speakLang to source lang when primaryText is empty
  const preview = resolvePaneContent({
    paneLang: 'th',
    latestTurn: null,
    liveTranscript: { input: 'Hello there', output: '' },
    activeSpeaker: null,
    partnerLang: 'en',
  });
  assert.ok(preview);
  assert.equal(preview.liveRole, 'receiving');
  assert.equal(preview.speakText, 'Hello there');
  assert.equal(preview.speakLang, 'en');

  // NaN guards on duration and requestedIndex
  assert.equal(formatRecordingDuration(Number.NaN), '0:00');
  const viewed = resolveViewedTurn([SAMPLE_TURN], Number.NaN);
  assert.equal(viewed.activeIndex, 0);
});

test('formatLiveSettingsSummary and formatLiveSettingsFull produce concise summaries for all live models and TTS pairings', () => {
  assert.equal(
    formatLiveSettingsSummary('gpt-6-luna-fast', 'soniox-tts-rt-v2'),
    'Luna Fast · Soniox'
  );
  assert.equal(
    formatLiveSettingsSummary('gpt-6-luna-fast', 'gemini-3.8-tts'),
    'Luna Fast · Gemini 3.8'
  );
  assert.equal(
    formatLiveSettingsFull('gpt-6-luna-fast', 'soniox-tts-rt-v2'),
    'GPT 6 Luna Fast · Soniox'
  );
  assert.equal(
    formatLiveSettingsSummary('gemini-4-hydrogen', 'gemini-3.8-tts'),
    'Hydrogen · Gemini 3.8'
  );
  assert.equal(
    formatLiveSettingsSummary('gemini-4-hydrogen', 'soniox-tts-rt-v2'),
    'Hydrogen · Soniox'
  );
  assert.equal(
    formatLiveSettingsSummary('gemini-4-neon', 'gemini-3.8-tts'),
    'Neon · Gemini 3.8'
  );
  assert.equal(
    formatLiveSettingsSummary('claude-haiku-5-5', 'soniox-tts-rt-v2'),
    'Haiku 5.5 · Soniox'
  );
  assert.equal(
    formatLiveSettingsSummary('soniox-direct', 'soniox-tts-rt-v2'),
    'Soniox Direct'
  );
  assert.equal(
    formatLiveSettingsSummary('soniox-direct', 'gemini-3.8-tts'),
    'Soniox Direct · Gemini 3.8'
  );
  assert.equal(
    formatLiveSettingsSummary('gemini-live-1', 'soniox-tts-rt-v2'),
    'Gemini Live 1'
  );

  assert.equal(
    formatLiveSettingsFull('gemini-live-1', 'soniox-tts-rt-v2'),
    'Gemini Live 1'
  );
  assert.equal(
    formatLiveSettingsSummary('gemini-live-duplex-1', 'soniox-tts-rt-v2'),
    'Gemini Live Duplex 1 (Beta)'
  );
  assert.equal(
    formatLiveSettingsFull('gemini-4-hydrogen', 'gemini-3.8-tts'),
    'Gemini 4 Hydrogen · Gemini 3.8'
  );
  assert.equal(
    formatLiveSettingsFull('soniox-direct', 'gemini-3.8-tts'),
    'Soniox Direct · Gemini 3.8'
  );
});

test('getSpineLabels provides unified autoLiveAria and liveSettings summaries across en/et/th for zero-drift and legacy models', () => {
  const base = {
    tone: 'couple' as const,
    isAutoLiveActive: false,
    isLiveMuted: false,
    voiceEnabled: true,
    isSideBySide: false,
    darkMode: false,
  };

  // Defaults to Soniox Gemini Polish + Soniox TTS
  const enDefault = getSpineLabels({ ...base, mainLang: 'en' });
  assert.equal(enDefault.autoLiveIdle, 'Live');
  assert.equal(enDefault.liveSettingsShort, 'Polish · Soniox');
  assert.equal(enDefault.liveSettingsModelShort, 'Polish');
  assert.equal(
    enDefault.autoLiveAria,
    'Start hands-free two-way Live interpreter'
  );
  assert.match(enDefault.liveSettingsAria, /Soniox \+ Gemini Register Polish · Soniox/);
  assert.match(enDefault.liveSettingsTitle, /Soniox \+ Gemini Register Polish · Soniox/);

  // Gemini Live Translate opt-in hides TTS selection
  const enLiveTranslate = getSpineLabels({
    ...base,
    mainLang: 'en',
    liveModel: 'gemini_live_translate',
  });
  assert.equal(enLiveTranslate.liveSettingsShort, 'Gemini Live Translate');
  assert.equal(enLiveTranslate.liveSettingsModelShort, 'Live Translate');

  // Active state uses unified Stop aria across en / et / th regardless of model
  const enActive = getSpineLabels({
    ...base,
    mainLang: 'en',
    liveModel: 'soniox-direct',
    liveTts: 'soniox-tts-rt-v2',
    isAutoLiveActive: true,
  });
  assert.equal(enActive.autoLiveAria, 'Stop hands-free Live interpreter');
  assert.equal(enActive.liveSettingsShort, 'Soniox Direct');
  assert.equal(enActive.liveSettingsModelShort, 'Direct');

  // Gemini Live 1 omits TTS from summary and full title
  const enGeminiLive = getSpineLabels({
    ...base,
    mainLang: 'en',
    liveModel: 'gemini-live-1',
    liveTts: 'soniox-tts-rt-v2',
  });
  assert.equal(enGeminiLive.liveSettingsShort, 'Gemini Live 1');
  assert.equal(enGeminiLive.liveSettingsModelShort, 'Live 1');
  assert.equal(enGeminiLive.liveSettingsAria, 'Live settings (Gemini Live 1)');

  // Estonian — idle & active with Claude Haiku 5.5 + Soniox TTS
  const etHaiku = getSpineLabels({
    ...base,
    mainLang: 'et',
    partnerLang: 'et',
    liveModel: 'claude-haiku-5-5',
    liveTts: 'soniox-tts-rt-v2',
  });
  const etHaikuActive = getSpineLabels({
    ...base,
    mainLang: 'et',
    partnerLang: 'et',
    liveModel: 'claude-haiku-5-5',
    liveTts: 'soniox-tts-rt-v2',
    isAutoLiveActive: true,
  });
  assert.equal(etHaiku.autoLiveIdle, 'Otse');
  assert.equal(etHaiku.liveSettingsShort, 'Haiku 5.5 · Soniox');
  assert.equal(etHaiku.liveSettingsModelShort, 'Haiku 5.5');
  assert.match(etHaiku.liveSettingsAria, /Claude Haiku 5\.5 · Soniox/);
  assert.equal(etHaiku.autoLiveAria, 'Alusta käed-vaba kahepoolset otsetõlget');
  assert.equal(etHaikuActive.autoLiveAria, 'Peata käed-vaba otsetõlge');

  // Thai — idle & active with Gemini 4 Neon + Gemini 3.8 TTS
  const thNeon = getSpineLabels({
    ...base,
    mainLang: 'th',
    liveModel: 'gemini-4-neon',
    liveTts: 'gemini-3.8-tts',
  });
  const thNeonActive = getSpineLabels({
    ...base,
    mainLang: 'th',
    liveModel: 'gemini-4-neon',
    liveTts: 'gemini-3.8-tts',
    isAutoLiveActive: true,
  });
  assert.equal(thNeon.autoLiveIdle, 'แปลสด');
  assert.equal(thNeon.liveSettingsShort, 'Neon · Gemini 3.8');
  assert.equal(thNeon.liveSettingsModelShort, 'Neon');
  assert.match(thNeon.liveSettingsTitle, /Gemini 4 Neon · Gemini 3\.8/);
  assert.equal(thNeon.autoLiveAria, 'เริ่มแปลสดอัตโนมัติสองภาษา');
  assert.equal(thNeonActive.autoLiveAria, 'หยุดแปลสดอัตโนมัติ');
});

test('segmentTextWithUncertainSpans partitions text cleanly, clamps offsets, and deduplicates overlaps with zero character loss', () => {
  assert.deepEqual(segmentTextWithUncertainSpans('', []), []);
  assert.deepEqual(segmentTextWithUncertainSpans('Hello world'), [
    { text: 'Hello world' },
  ]);
  assert.deepEqual(segmentTextWithUncertainSpans('Hello world', []), [
    { text: 'Hello world' },
  ]);

  const text = 'Meet at Starbucks at 7:30 pm';
  const spans: UncertainSpan[] = [
    { start: 21, end: 25, text: '7:30', confidence: 0.68, isEntityOrNumber: true },
    { start: 8, end: 17, text: 'Starbucks', confidence: 0.62, isEntityOrNumber: true },
  ];
  const segments = segmentTextWithUncertainSpans(text, spans);
  assert.equal(segments.map((s) => s.text).join(''), text);
  assert.deepEqual(
    segments.map((s) => ({ text: s.text, uncertain: Boolean(s.uncertain) })),
    [
      { text: 'Meet at ', uncertain: false },
      { text: 'Starbucks', uncertain: true },
      { text: ' at ', uncertain: false },
      { text: '7:30', uncertain: true },
      { text: ' pm', uncertain: false },
    ]
  );

  // Overlapping, nested, out-of-range, negative, inverted, and NaN spans
  const messyText = 'ราคา 550 บาท';
  const messySpans: UncertainSpan[] = [
    { start: -10, end: 4, text: 'ราคา', confidence: 0.65 },
    { start: 2, end: 8, text: 'คา 550', confidence: 0.52, isEntityOrNumber: true },
    { start: 3, end: 6, text: 'า 5', confidence: 0.45 }, // nested inside [2,8)
    { start: 9, end: 999, text: 'บาท', confidence: 0.6 },
    { start: 50, end: 60, text: 'oob', confidence: 0.4 },
    { start: 7, end: 3, text: 'inverted', confidence: 0.3 },
    { start: Number.NaN, end: 5, text: 'nan', confidence: 0.2 },
  ];
  const messySegs = segmentTextWithUncertainSpans(messyText, messySpans);
  assert.equal(messySegs.map((s) => s.text).join(''), messyText);
  assert.equal(messySegs.filter((s) => s.uncertain).length, 3);
  assert.equal(messySegs[0]?.text, 'ราคา');
  assert.equal(messySegs[1]?.text, ' 550');
  assert.equal(messySegs[2]?.text, ' ');
  assert.equal(messySegs[2]?.uncertain, undefined);
  assert.equal(messySegs[3]?.text, 'บาท');
});

test('segmentTextWithUncertainSpans relocates drifted offsets to nearest cursor-ordered exact match and skips absent spans', () => {
  // 1. Coalesced punctuation drift: client kept "." between merged segments ("Starbucks" shifted +1 from 21..30 to 22..31)
  const coalescedText = 'I want to go because. Starbucks is closed';
  const coalescedSpans: UncertainSpan[] = [
    { start: 21, end: 30, text: 'Starbucks', confidence: 0.61, isEntityOrNumber: true },
  ];
  const coalescedSegs = segmentTextWithUncertainSpans(coalescedText, coalescedSpans);
  assert.equal(coalescedSegs.map((s) => s.text).join(''), coalescedText);
  assert.deepEqual(
    coalescedSegs.map((s) => ({ text: s.text, uncertain: Boolean(s.uncertain) })),
    [
      { text: 'I want to go because. ', uncertain: false },
      { text: 'Starbucks', uncertain: true },
      { text: ' is closed', uncertain: false },
    ]
  );
  assert.equal(coalescedSegs[1]?.uncertain?.start, 22);
  assert.equal(coalescedSegs[1]?.uncertain?.end, 31);

  // 2. Negative drift after cleaning removes earlier noise tag (even when rawStart > text.length)
  const cleanedText = 'Uh ok';
  const cleanedSpans: UncertainSpan[] = [
    { start: 11, end: 13, text: 'ok', confidence: 0.58 },
  ];
  const cleanedSegs = segmentTextWithUncertainSpans(cleanedText, cleanedSpans);
  assert.equal(cleanedSegs.map((s) => s.text).join(''), cleanedText);
  assert.deepEqual(
    cleanedSegs.map((s) => ({ text: s.text, uncertain: Boolean(s.uncertain) })),
    [
      { text: 'Uh ', uncertain: false },
      { text: 'ok', uncertain: true },
    ]
  );

  // 3. Repeated words stay cursor-ordered and choose the nearest match without jumping backwards
  const repeatedText = 'I want to go to Starbucks. Starbucks is closed.';
  const repeatedSpans: UncertainSpan[] = [
    { start: 16, end: 25, text: 'Starbucks', confidence: 0.64, isEntityOrNumber: true },
    // Drifted -1 from 27..36 (server dropped the period)
    { start: 26, end: 35, text: 'Starbucks', confidence: 0.59, isEntityOrNumber: true },
  ];
  const repeatedSegs = segmentTextWithUncertainSpans(repeatedText, repeatedSpans);
  assert.equal(repeatedSegs.map((s) => s.text).join(''), repeatedText);
  assert.deepEqual(
    repeatedSegs.map((s) => ({ text: s.text, uncertain: Boolean(s.uncertain) })),
    [
      { text: 'I want to go to ', uncertain: false },
      { text: 'Starbucks', uncertain: true },
      { text: '. ', uncertain: false },
      { text: 'Starbucks', uncertain: true },
      { text: ' is closed.', uncertain: false },
    ]
  );
  assert.equal(repeatedSegs[3]?.uncertain?.start, 27);
  assert.equal(repeatedSegs[3]?.uncertain?.end, 36);

  // Repeated short word: picks nearest match to drifted offset, then cursor advances for the next span
  const repeatNoText = 'no, no, no.';
  const repeatNoSegs = segmentTextWithUncertainSpans(repeatNoText, [
    { start: 5, end: 7, text: 'no', confidence: 0.6 }, // nearest is 4..6 (dist 1)
    { start: 9, end: 11, text: 'no', confidence: 0.55 }, // cursor >= 6 -> 8..10 (dist 1)
  ]);
  assert.equal(repeatNoSegs.map((s) => s.text).join(''), repeatNoText);
  assert.deepEqual(
    repeatNoSegs.map((s) => ({ text: s.text, uncertain: Boolean(s.uncertain) })),
    [
      { text: 'no, ', uncertain: false },
      { text: 'no', uncertain: true },
      { text: ', ', uncertain: false },
      { text: 'no', uncertain: true },
      { text: '.', uncertain: false },
    ]
  );

  // 4. Absent or mutated span text is skipped cleanly — NEVER underlines shifted/wrong characters
  const mutatedText = 'Did you go to Starbucks?';
  const mutatedSegs = segmentTextWithUncertainSpans(mutatedText, [
    { start: 14, end: 24, text: 'Starbucks.', confidence: 0.5 },
    { start: 0, end: 5, text: 'Ghost', confidence: 0.4 },
  ]);
  assert.deepEqual(mutatedSegs, [{ text: mutatedText }]);

  // 5. Match far beyond the drift window is skipped instead of highlighting an unrelated distant word
  const farText = `${'x'.repeat(50)} hello`;
  const farSegs = segmentTextWithUncertainSpans(farText, [
    { start: 0, end: 5, text: 'hello', confidence: 0.5 },
  ]);
  assert.deepEqual(farSegs, [{ text: farText }]);

  // 6. Unspaced Thai script relocates cleanly without requiring ASCII word boundaries
  const thaiText = 'วันนี้ไปพารากอนกับเพื่อน';
  const thaiSegs = segmentTextWithUncertainSpans(thaiText, [
    { start: 6, end: 13, text: 'พารากอน', confidence: 0.62, isEntityOrNumber: true },
  ]);
  assert.equal(thaiSegs.map((s) => s.text).join(''), thaiText);
  assert.deepEqual(
    thaiSegs.map((s) => ({ text: s.text, uncertain: Boolean(s.uncertain) })),
    [
      { text: 'วันนี้ไป', uncertain: false },
      { text: 'พารากอน', uncertain: true },
      { text: 'กับเพื่อน', uncertain: false },
    ]
  );
});

test('resolvePaneContent and pickLiveTranscriptForPane preserve committedText, provisionalText, uncertainSpans, and avgConfidence', () => {
  const spans: UncertainSpan[] = [
    { start: 9, end: 12, text: '550', confidence: 0.61, isEntityOrNumber: true },
  ];

  // Provisional-only preview detects speaker language and exposes provisionalText cleanly
  assert.equal(
    resolveAutoLiveSpeakerLang(
      { input: '', provisionalInput: 'It costs five', output: '' },
      'en'
    ),
    'en'
  );
  const provisionalOnlyEn = resolvePaneContent({
    paneLang: 'en',
    latestTurn: null,
    liveTranscript: {
      input: '',
      provisionalInput: 'It costs five',
      output: '',
      sourceLang: 'en',
      targetLang: 'th',
    },
    activeSpeaker: 'auto',
    partnerLang: 'en',
  });
  assert.ok(provisionalOnlyEn);
  assert.equal(provisionalOnlyEn.committedText, '');
  assert.equal(provisionalOnlyEn.provisionalText, 'It costs five');
  assert.equal(provisionalOnlyEn.primaryText, 'It costs five');
  assert.equal(provisionalOnlyEn.isLivePreview, true);
  assert.equal(provisionalOnlyEn.liveRole, 'speaking');

  // Committed prefix + trailing provisional keeps both distinct for prefix-locked rendering
  const splitEn = resolvePaneContent({
    paneLang: 'en',
    latestTurn: null,
    liveTranscript: {
      input: 'It costs 550',
      provisionalInput: 'baht maybe',
      output: 'ราคา 550 บาท',
      sourceLang: 'en',
      targetLang: 'th',
      uncertainSpans: spans,
      avgConfidence: 0.78,
    },
    activeSpeaker: 'auto',
    partnerLang: 'en',
  });
  assert.ok(splitEn);
  assert.equal(splitEn.committedText, 'It costs 550');
  assert.equal(splitEn.provisionalText, 'baht maybe');
  assert.equal(splitEn.primaryText, 'It costs 550 baht maybe');
  assert.deepEqual(splitEn.uncertainSpans, spans);
  assert.equal(splitEn.avgConfidence, 0.78);

  // Receiving Thai pane does NOT apply English input uncertainSpans onto Thai translation
  const splitTh = resolvePaneContent({
    paneLang: 'th',
    latestTurn: null,
    liveTranscript: {
      input: 'It costs 550',
      provisionalInput: 'baht maybe',
      output: 'ราคา 550 บาท',
      sourceLang: 'en',
      targetLang: 'th',
      uncertainSpans: spans,
      avgConfidence: 0.78,
    },
    activeSpeaker: 'auto',
    partnerLang: 'en',
  });
  assert.ok(splitTh);
  assert.equal(splitTh.committedText, 'ราคา 550 บาท');
  assert.equal(splitTh.provisionalText, undefined);
  assert.equal(splitTh.secondaryText, 'It costs 550 baht maybe');
  assert.equal(splitTh.uncertainSpans, undefined);
  assert.equal(splitTh.avgConfidence, undefined);

  // Thai committed + provisional joins seamlessly without artificial space
  assert.equal(needsSpaceBetweenCommittedAndProvisional('ราคา', 'ห้าร้อยบาท'), false);
  assert.equal(needsSpaceBetweenCommittedAndProvisional('It costs', '550'), true);
  assert.equal(needsSpaceBetweenCommittedAndProvisional('Hello', ','), false);
  const thaiCombined = resolvePaneContent({
    paneLang: 'th',
    latestTurn: null,
    liveTranscript: {
      input: 'ราคา',
      provisionalInput: 'ห้าร้อยบาท',
      output: '',
      sourceLang: 'th',
      targetLang: 'en',
    },
    activeSpeaker: 'auto',
    partnerLang: 'en',
  });
  assert.equal(thaiCombined?.committedText, 'ราคา');
  assert.equal(thaiCombined?.provisionalText, 'ห้าร้อยบาท');
  assert.equal(thaiCombined?.primaryText, 'ราคาห้าร้อยบาท');

  // Committed ConversationTurn exposes uncertainSpans on speaker pane only
  const turnWithUncertainty: ConversationTurn = {
    ...SAMPLE_TURN,
    originalText: 'It costs 550 baht',
    translatedText: 'ราคา 550 บาท',
    uncertainSpans: spans,
    avgConfidence: 0.76,
  };
  const speakerResolved = resolvePaneContent({
    paneLang: 'en',
    latestTurn: turnWithUncertainty,
    liveTranscript: null,
    activeSpeaker: null,
  });
  const listenerResolved = resolvePaneContent({
    paneLang: 'th',
    latestTurn: turnWithUncertainty,
    liveTranscript: null,
    activeSpeaker: null,
  });
  assert.deepEqual(speakerResolved?.uncertainSpans, spans);
  assert.equal(speakerResolved?.avgConfidence, 0.76);
  assert.equal(speakerResolved?.committedText, 'It costs 550 baht');
  assert.equal(listenerResolved?.uncertainSpans, undefined);
  assert.equal(listenerResolved?.avgConfidence, undefined);

  // pickLiveTranscriptForPane preserves provisionalInput and uncertainty metadata across concurrent turns
  const picked = pickLiveTranscriptForPane({
    paneLang: 'en',
    liveTranscripts: [
      {
        turnId: 1,
        input: 'It costs 550',
        provisionalInput: 'baht',
        output: '',
        sourceLang: 'en',
        targetLang: 'th',
        uncertainSpans: spans,
        avgConfidence: 0.72,
      },
      {
        turnId: 2,
        input: '',
        provisionalInput: 'ไปกันเถอะ',
        output: '',
        sourceLang: 'th',
        targetLang: 'en',
      },
    ],
    fallback: null,
    partnerLang: 'en',
  });
  assert.deepEqual(picked, {
    input: 'It costs 550',
    provisionalInput: 'baht',
    output: '',
    sourceLang: 'en',
    targetLang: 'th',
    uncertainSpans: spans,
    avgConfidence: 0.72,
  });
});

test('selectPrimaryHealthBanner enforces strict priority order and handles empty/idle/recovered cases', () => {
  const cleanDiagnostics = (
    patch: Partial<LiveDiagnosticsState> = {}
  ): LiveDiagnosticsState => ({
    track: {
      aecStatus: 'on',
      noiseSuppression: true,
      autoGainControl: false,
      sampleRateHz: 48000,
      channelCount: 1,
      isBluetoothLabel: false,
      narrowbandDetected: false,
      outputLatencyMs: 20,
    },
    snrDb: 18,
    clippingRatio: 0,
    micLowWarning: false,
    speakingRateWpm: 130,
    speakingFastWarning: false,
    playbackUnderrunCount: 0,
    rtfShedding: false,
    recoveryState: 'none',
    lastHealthEvent: null,
    ...patch,
  });

  // Idle / null / healthy cases return null
  assert.equal(selectPrimaryHealthBanner(null, 'idle', false), null);
  assert.equal(selectPrimaryHealthBanner(null, 'idle', true), null);
  assert.equal(
    selectPrimaryHealthBanner(
      cleanDiagnostics({ track: { ...cleanDiagnostics().track!, aecStatus: 'off' } }),
      'idle',
      false
    ),
    null
  );
  assert.equal(selectPrimaryHealthBanner(null, 'listening', false), null);
  assert.equal(
    selectPrimaryHealthBanner(cleanDiagnostics(), 'listening', false),
    null
  );

  // Recovered health event is ignored
  assert.equal(
    selectPrimaryHealthBanner(
      cleanDiagnostics({
        lastHealthEvent: {
          code: 'rtf_shedding',
          severity: 'info',
          detail: 'recovered',
        },
      }),
      'listening',
      false
    ),
    null
  );

  // Priority 1: tap-to-unlock beats everything (even aec_off + recovering-mic)
  const unlock = selectPrimaryHealthBanner(
    cleanDiagnostics({
      track: { ...cleanDiagnostics().track!, aecStatus: 'off', narrowbandDetected: true },
      recoveryState: 'recovering-mic',
      clippingRatio: 0.08,
    }),
    'muted',
    true
  );
  assert.equal(unlock?.code, 'tap-to-unlock');
  assert.equal(unlock?.showTapToUnlock, true);
  assert.equal(unlock?.showSwitchToPtt, false);

  // Priority 2: aec_off & echo_leak beat asr_stall/narrowband and set showSwitchToPtt: true
  const aecOff = selectPrimaryHealthBanner(
    cleanDiagnostics({
      track: { ...cleanDiagnostics().track!, aecStatus: 'off', narrowbandDetected: true },
      recoveryState: 'recovering-mic',
    }),
    'listening',
    false
  );
  assert.equal(aecOff?.code, 'aec_off');
  assert.equal(aecOff?.showSwitchToPtt, true);

  const echoLeak = selectPrimaryHealthBanner(
    cleanDiagnostics({
      track: { ...cleanDiagnostics().track!, narrowbandDetected: true },
      recoveryState: 'recovering-mic',
      lastHealthEvent: { code: 'echo_leak', severity: 'warn' },
    }),
    'listening',
    false
  );
  assert.equal(echoLeak?.code, 'echo_leak');
  assert.equal(echoLeak?.showSwitchToPtt, true);

  // Priority 3: asr_stall / recovering-mic beat narrowband_bt
  const asrStall = selectPrimaryHealthBanner(
    cleanDiagnostics({
      track: { ...cleanDiagnostics().track!, narrowbandDetected: true },
      recoveryState: 'slow-translation',
    }),
    'listening',
    false
  );
  assert.equal(asrStall?.code, 'asr_stall');
  assert.equal(asrStall?.showSwitchToPtt, false);

  const recoveringMic = selectPrimaryHealthBanner(
    cleanDiagnostics({
      track: { ...cleanDiagnostics().track!, narrowbandDetected: true },
      recoveryState: 'recovering-mic',
    }),
    'listening',
    false
  );
  assert.equal(recoveringMic?.code, 'recovering-mic');

  // Priority 4: narrowband_bt beats mic_clipping/mic_low
  const narrowband = selectPrimaryHealthBanner(
    cleanDiagnostics({
      track: { ...cleanDiagnostics().track!, narrowbandDetected: true },
      clippingRatio: 0.05,
      micLowWarning: true,
    }),
    'listening',
    false
  );
  assert.equal(narrowband?.code, 'narrowband_bt');

  // Priority 5: mic_clipping beats mic_low and speaking_fast
  const clipping = selectPrimaryHealthBanner(
    cleanDiagnostics({
      clippingRatio: 0.04,
      micLowWarning: true,
      speakingFastWarning: true,
    }),
    'listening',
    false
  );
  assert.equal(clipping?.code, 'mic_clipping');

  const micLow = selectPrimaryHealthBanner(
    cleanDiagnostics({
      micLowWarning: true,
      speakingFastWarning: true,
    }),
    'listening',
    false
  );
  assert.equal(micLow?.code, 'mic_low');

  // Priority 6: speaking_fast beats rtf_shedding / queue_busy / fallbacks
  const speakingFast = selectPrimaryHealthBanner(
    cleanDiagnostics({
      speakingFastWarning: true,
      rtfShedding: true,
      recoveryState: 'queue-busy',
    }),
    'listening',
    false
  );
  assert.equal(speakingFast?.code, 'speaking_fast');

  // Priority 7: rtf_shedding > queue_busy > model_fallback > tts_fallback
  assert.equal(
    selectPrimaryHealthBanner(
      cleanDiagnostics({ rtfShedding: true, recoveryState: 'queue-busy' }),
      'listening',
      false
    )?.code,
    'rtf_shedding'
  );
  assert.equal(
    selectPrimaryHealthBanner(
      cleanDiagnostics({ recoveryState: 'queue-busy' }),
      'listening',
      false
    )?.code,
    'queue_busy'
  );
  assert.equal(
    selectPrimaryHealthBanner(
      cleanDiagnostics({
        lastHealthEvent: { code: 'model_fallback', severity: 'info', atMs: 10_000 },
      }),
      'listening',
      false,
      15_000
    )?.code,
    'model_fallback'
  );
  // Expired transient event clears when nowMs is beyond TTL
  assert.equal(
    selectPrimaryHealthBanner(
      cleanDiagnostics({
        lastHealthEvent: { code: 'model_fallback', severity: 'info', atMs: 10_000 },
      }),
      'listening',
      false,
      25_000
    ),
    null
  );
  assert.equal(
    selectPrimaryHealthBanner(
      cleanDiagnostics({
        lastHealthEvent: { code: 'tts_fallback', severity: 'info' },
      }),
      'listening',
      false
    )?.code,
    'tts_fallback'
  );
});

test('getGatheringSpeakerPalette cycles cleanly across 6 distinct light/dark palettes and guards non-finite/negative indices', () => {
  const expectedFamilies = ['violet', 'sky', 'amber', 'rose', 'emerald', 'indigo'];
  const palettes = expectedFamilies.map((_, idx) =>
    getGatheringSpeakerPalette(idx)
  );
  for (let i = 0; i < expectedFamilies.length; i++) {
    const family = expectedFamilies[i]!;
    const palette = palettes[i]!;
    assert.match(palette.badge, new RegExp(`bg-${family}-`));
    assert.match(palette.badge, new RegExp(`dark:bg-${family}-`));
    assert.match(palette.dot, new RegExp(`bg-${family}-`));
    assert.match(palette.border, new RegExp(`border-l-${family}-`));
  }

  // Wraps modulo 6 and handles negative / non-integer / NaN safely
  assert.deepEqual(getGatheringSpeakerPalette(6), palettes[0]);
  assert.deepEqual(getGatheringSpeakerPalette(7), palettes[1]);
  assert.deepEqual(getGatheringSpeakerPalette(-1), palettes[5]);
  assert.deepEqual(getGatheringSpeakerPalette(2.9), palettes[2]);
  assert.deepEqual(getGatheringSpeakerPalette(Number.NaN), palettes[0]);
  assert.deepEqual(
    getGatheringSpeakerPalette(Number.POSITIVE_INFINITY),
    palettes[0]
  );
});
