import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_SIMULTANEOUS_MIN_START_CHARS,
  FAST_ECHO_SUPPRESS_WINDOW_MS,
  FAST_IDLE_PENDING_STALE_MS,
  FAST_MANUAL_FINALIZE_MAX_SETTLE_MS,
  FAST_MANUAL_FINALIZE_SETTLE_MS,
  FAST_MANUAL_FINALIZE_WAIT_EMPTY_MS,
  FAST_RECENTLY_FLUSHED_TURN_MS,
  FAST_TRANSLATION_MAX_SETTLE_MS,
  FAST_TRANSLATION_TRAILING_SETTLE_MS,
  FAST_TRANSLATION_WAIT_AFTER_END_MS,
  FastLiveTranslationCoordinator,
  SIMULTANEOUS_PUNCT_MIN_COMPACT_CHARS,
  SONIOX_TTS_MODEL,
  SONIOX_TTS_SAMPLE_RATE,
  buildSonioxFastStartConfig,
  buildSonioxTtsCancelMessage,
  buildSonioxTtsStreamConfig,
  buildSonioxTtsTextChunk,
  extractSimultaneousStartChunk,
  hasTargetScriptForFastRelease,
  isInvalidFastTranslationFinal,
  isInvalidFastTranslationMidStream,
  parseSonioxTtsServerMessage,
  resolveSonioxFastSpeakerGender,
  resolveSonioxTtsVoice,
  segmentSonioxFastFrameTokens,
  splitSonioxFastFrameTokens,
} from './sonioxFastLiveLogic.ts';

function createCoordinatorHarness(
  opts: {
    simultaneousEnabled?: boolean;
    simultaneousMinStartChars?: number;
  } = {}
) {
  let nowMs = 1000;
  let nextTimerId = 1;
  const timers = new Map<number, { fireAt: number; fn: () => void }>();
  const events: Array<string> = [];

  const coordinator = new FastLiveTranslationCoordinator({
    simultaneousEnabled: opts.simultaneousEnabled,
    simultaneousMinStartChars: opts.simultaneousMinStartChars,
    now: () => nowMs,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fireAt: nowMs + ms, fn });
      return id;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
    callbacks: {
      onOutputTranscript: (delta, turnId) => {
        events.push(`out:${turnId}:${delta}`);
      },
      onStartTts: ({ turnId, targetLang, initialText }) => {
        events.push(`tts-start:${turnId}:${targetLang}:${initialText}`);
      },
      onAppendTts: (turnId, delta) => {
        events.push(`tts-append:${turnId}:${delta}`);
      },
      onFinishTts: (turnId, fullText) => {
        events.push(`tts-finish:${turnId}:${fullText}`);
      },
      onTurnEmpty: (turnId) => {
        events.push(`empty:${turnId}`);
      },
      onCancelTurnTts: (turnId) => {
        events.push(`tts-cancel:${turnId}`);
      },
    },
  });

  const advance = (ms: number) => {
    const target = nowMs + ms;
    for (;;) {
      let nextId: number | null = null;
      let nextAt = Infinity;
      for (const [id, t] of timers) {
        if (t.fireAt <= target && t.fireAt < nextAt) {
          nextAt = t.fireAt;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const t = timers.get(nextId)!;
      timers.delete(nextId);
      nowMs = t.fireAt;
      t.fn();
    }
    nowMs = target;
  };

  return { coordinator, events, advance, getNow: () => nowMs };
}

test('buildSonioxFastStartConfig enables two_way translation for auto live and one_way for directional', () => {
  const autoEn = buildSonioxFastStartConfig({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
  });
  assert.deepEqual(autoEn.translation, {
    type: 'two_way',
    language_a: 'th',
    language_b: 'en',
  });
  assert.equal(autoEn.enable_endpoint_detection, true);
  assert.equal(autoEn.enable_language_identification, true);

  const autoEt = buildSonioxFastStartConfig({
    direction: 'auto',
    partnerLang: 'et',
    turnMode: 'auto',
    tone: 'casual',
  });
  assert.deepEqual(autoEt.translation, {
    type: 'two_way',
    language_a: 'th',
    language_b: 'et',
  });

  const dirThToEt = buildSonioxFastStartConfig({
    direction: 'th-to-et',
    partnerLang: 'et',
    turnMode: 'manual',
    tone: 'polite',
  });
  assert.deepEqual(dirThToEt.translation, {
    type: 'one_way',
    target_language: 'et',
  });
});

test('Soniox TTS payload builders, voice mapping, and server frame parser follow tts-rt-v2 protocol', () => {
  // Legacy callers (options omitted) preserve Thai starter accents and default American gender-only voices
  assert.equal(resolveSonioxTtsVoice('male'), 'Adrian');
  assert.equal(resolveSonioxTtsVoice('female'), 'Grace');
  assert.equal(resolveSonioxTtsVoice('neutral'), 'Grace');
  assert.equal(resolveSonioxTtsVoice('male', 'th'), 'Bayu');
  assert.equal(resolveSonioxTtsVoice('female', 'th'), 'Huong');
  assert.equal(resolveSonioxTtsVoice('neutral', 'th'), 'Linh');
  assert.equal(resolveSonioxTtsVoice('male', 'en'), 'Adrian');
  assert.equal(resolveSonioxTtsVoice('female', 'en'), 'Grace');
  assert.equal(resolveSonioxTtsVoice('neutral', 'en'), 'Grace');
  assert.equal(resolveSonioxTtsVoice('male', 'et'), 'Adrian');
  assert.equal(resolveSonioxTtsVoice('female', 'et'), 'Grace');
  assert.equal(resolveSonioxTtsVoice('neutral', 'et'), 'Grace');

  // voiceAutoMatch=false: strictly default American gender-only voices, ignoring sourceLang
  for (const sourceLang of ['th', 'et', 'en', undefined] as const) {
    assert.equal(
      resolveSonioxTtsVoice('male', sourceLang, { voiceAutoMatch: false }),
      'Adrian'
    );
    assert.equal(
      resolveSonioxTtsVoice('female', sourceLang, { voiceAutoMatch: false }),
      'Grace'
    );
    assert.equal(
      resolveSonioxTtsVoice('neutral', sourceLang, { voiceAutoMatch: false }),
      'Grace'
    );
  }

  // voiceAutoMatch=true: accented starter presets matching gender + sourceLang until acoustic lock
  assert.equal(
    resolveSonioxTtsVoice('male', 'th', { voiceAutoMatch: true }),
    'Bayu'
  );
  assert.equal(
    resolveSonioxTtsVoice('female', 'th', { voiceAutoMatch: true }),
    'Huong'
  );
  assert.equal(
    resolveSonioxTtsVoice('neutral', 'th', { voiceAutoMatch: true }),
    'Linh'
  );
  assert.equal(
    resolveSonioxTtsVoice('male', 'et', { voiceAutoMatch: true }),
    'Tobias'
  );
  assert.equal(
    resolveSonioxTtsVoice('female', 'et', { voiceAutoMatch: true }),
    'Annika'
  );
  assert.equal(
    resolveSonioxTtsVoice('neutral', 'et', { voiceAutoMatch: true }),
    'Annika'
  );
  assert.equal(
    resolveSonioxTtsVoice('male', 'en', { voiceAutoMatch: true }),
    'Adrian'
  );
  assert.equal(
    resolveSonioxTtsVoice('female', 'en', { voiceAutoMatch: true }),
    'Hazel'
  );
  assert.equal(
    resolveSonioxTtsVoice('neutral', 'en', { voiceAutoMatch: true }),
    'Grace'
  );
  assert.equal(
    resolveSonioxTtsVoice('male', undefined, { voiceAutoMatch: true }),
    'Adrian'
  );
  assert.equal(
    resolveSonioxTtsVoice('female', undefined, { voiceAutoMatch: true }),
    'Hazel'
  );
  assert.equal(
    resolveSonioxTtsVoice('neutral', undefined, { voiceAutoMatch: true }),
    'Grace'
  );

  assert.equal(
    resolveSonioxFastSpeakerGender({
      sourceLang: 'th',
      enSpeakerGender: 'male',
      thSpeakerGender: 'female',
    }),
    'female'
  );
  assert.equal(
    resolveSonioxFastSpeakerGender({
      sourceLang: 'et',
      enSpeakerGender: 'male',
      thSpeakerGender: 'female',
    }),
    'male'
  );

  assert.deepEqual(
    buildSonioxTtsStreamConfig({
      streamId: 'fast-1',
      targetLang: 'th',
      voice: 'Adrian',
    }),
    {
      model: SONIOX_TTS_MODEL,
      language: 'th',
      voice: 'Adrian',
      audio_format: 'pcm_s16le',
      sample_rate: SONIOX_TTS_SAMPLE_RATE,
      stream_id: 'fast-1',
      return_timestamps: true,
    }
  );
  assert.deepEqual(
    buildSonioxTtsTextChunk({
      streamId: 'fast-1',
      text: 'สวัสดี',
      textEnd: true,
    }),
    { stream_id: 'fast-1', text: 'สวัสดี', text_end: true }
  );
  assert.deepEqual(buildSonioxTtsCancelMessage('fast-1'), {
    stream_id: 'fast-1',
    cancel: true,
  });

  const audioMsg = parseSonioxTtsServerMessage(
    JSON.stringify({
      stream_id: 'fast-1',
      audio: 'AAAA',
      audio_end: true,
      character_start_times_seconds: [0, 0.12],
      character_end_times_seconds: [0.12, 0.3],
    })
  );
  assert.equal(audioMsg?.streamId, 'fast-1');
  assert.equal(audioMsg?.audio, 'AAAA');
  assert.equal(audioMsg?.audioEnd, true);
  assert.equal(audioMsg?.terminated, false);
  assert.deepEqual(audioMsg?.characterStartTimesSeconds, [0, 0.12]);
  assert.deepEqual(audioMsg?.characterEndTimesSeconds, [0.12, 0.3]);

  const nestedTimestampMsg = parseSonioxTtsServerMessage(
    JSON.stringify({
      stream_id: 'fast-2',
      timestamps: {
        character_start_times_seconds: [0.1, 'bad', 0.4],
        character_end_times_seconds: [0.2, 0.5],
      },
    })
  );
  assert.deepEqual(nestedTimestampMsg?.characterStartTimesSeconds, [0.1, 0.4]);
  assert.deepEqual(nestedTimestampMsg?.characterEndTimesSeconds, [0.2, 0.5]);

  const errMsg = parseSonioxTtsServerMessage(
    JSON.stringify({
      stream_id: 'fast-1',
      error_code: 400,
      error_type: 'invalid_stream_state',
      error_message: 'duplicate stream',
    })
  );
  assert.equal(errMsg?.errorCode, 400);
  assert.equal(errMsg?.errorType, 'invalid_stream_state');

  assert.equal(parseSonioxTtsServerMessage('not-json'), null);
  assert.equal(parseSonioxTtsServerMessage('[]'), null);
});

test('splitSonioxFastFrameTokens routes translation tokens by source_language across interleaved bilingual frames', () => {
  const split = splitSonioxFastFrameTokens(
    [
      { text: 'Hello', is_final: true, language: 'en', translation_status: 'original' },
      { text: 'ไปกัน', is_final: true, language: 'th', translation_status: 'original' },
      {
        text: 'สวัสดี',
        is_final: true,
        language: 'th',
        source_language: 'en',
        translation_status: 'translation',
      },
      {
        text: "Let's go",
        is_final: true,
        language: 'en',
        source_language: 'th',
        translation_status: 'translation',
      },
      // Non-final translation tokens should not duplicate finalized stream
      {
        text: 'provisional',
        is_final: false,
        language: 'en',
        source_language: 'th',
        translation_status: 'translation',
      },
      { text: '<end>', is_final: true },
    ],
    'en',
    true
  );

  assert.equal(split.originalTokens.length, 3);
  assert.equal(split.finalizedTranslationsByLane.get('partner'), 'สวัสดี');
  assert.equal(split.finalizedTranslationsByLane.get('th'), "Let's go");
});

test('FastLiveTranslationCoordinator starts TTS immediately at <end> and pipes trailing translation tokens seamlessly', () => {
  const h = createCoordinatorHarness();

  h.coordinator.noteInputEmitted('partner', 1, { sourceLang: 'en', targetLang: 'th' });
  h.coordinator.pushTranslationDelta('partner', 'อยากกิน', {
    sourceLang: 'en',
    targetLang: 'th',
  });
  h.coordinator.onTurnDispatched({
    laneId: 'partner',
    turnId: 1,
    sourceLang: 'en',
    targetLang: 'th',
  });

  // TTS starts with zero delay on <end>
  assert.deepEqual(h.events, [
    'out:1:อยากกิน',
    'tts-start:1:th:อยากกิน',
  ]);

  // Trailing translation word arrives 50ms after <end> (inside the 80ms idle-reset settle window)
  h.advance(50);
  h.coordinator.pushTranslationDelta('partner', 'กาแฟไหม');
  assert.deepEqual(h.events, [
    'out:1:อยากกิน',
    'tts-start:1:th:อยากกิน',
    'out:1:กาแฟไหม',
    'tts-append:1:กาแฟไหม',
  ]);

  // After trailing settle window elapses, TTS finishes cleanly
  h.advance(FAST_TRANSLATION_TRAILING_SETTLE_MS + 10);
  assert.equal(h.events[h.events.length - 1], 'tts-finish:1:อยากกินกาแฟไหม');
});

test('FastLiveTranslationCoordinator waits cleanly when translation arrives after <end> and drops empty turns on timeout', () => {
  const h = createCoordinatorHarness();

  h.coordinator.noteInputEmitted('th', 2, { sourceLang: 'th', targetLang: 'et' });
  h.coordinator.onTurnDispatched({
    laneId: 'th',
    turnId: 2,
    sourceLang: 'th',
    targetLang: 'et',
  });

  // Translation arrives 150ms after <end>
  h.advance(150);
  h.coordinator.pushTranslationDelta('th', 'Jah, muidugi!');
  h.advance(FAST_TRANSLATION_TRAILING_SETTLE_MS + 10);

  assert.deepEqual(h.events, [
    'out:2:Jah, muidugi!',
    'tts-start:2:et:Jah, muidugi!',
    'tts-finish:2:Jah, muidugi!',
  ]);

  // Turn 3 never receives any translation -> settles empty after timeout
  h.coordinator.noteInputEmitted('th', 3, { sourceLang: 'th', targetLang: 'et' });
  h.coordinator.onTurnDispatched({
    laneId: 'th',
    turnId: 3,
    sourceLang: 'th',
    targetLang: 'et',
  });
  h.advance(FAST_TRANSLATION_WAIT_AFTER_END_MS + 10);
  assert.equal(h.events[h.events.length - 1], 'empty:3');
});

test('FastLiveTranslationCoordinator suppresses echo-dropped translations and flushes prior turn when next turn starts', () => {
  const h = createCoordinatorHarness();

  // Echo-held turn accumulates translation silently, then is dropped as echo
  h.coordinator.pushTranslationDelta('th', 'Echoed text');
  h.coordinator.noteEchoDropped('th');
  // Trailing echo translation 100ms later is also ignored
  h.advance(100);
  h.coordinator.pushTranslationDelta('th', ' trailing echo');
  assert.deepEqual(h.events, []);

  // Real speech arrives immediately after -> clears echo suppression and starts fresh
  h.coordinator.noteInputEmitted('th', 10, { sourceLang: 'th', targetLang: 'en' });
  h.coordinator.pushTranslationDelta('th', 'Real speech');
  h.coordinator.onTurnDispatched({
    laneId: 'th',
    turnId: 10,
    sourceLang: 'th',
    targetLang: 'en',
  });

  // Next real turn starts speaking 50ms later -> immediately finishes turn 10's TTS stream!
  h.advance(50);
  h.coordinator.noteInputEmitted('th', 11, { sourceLang: 'th', targetLang: 'en' });
  assert.deepEqual(h.events, [
    'out:10:Real speech',
    'tts-start:10:en:Real speech',
    'tts-finish:10:Real speech',
  ]);
});

test('segmentSonioxFastFrameTokens preserves <fin> with provisional tokens, separates multi-turn frames, and persists lastLane', () => {
  // 1. [orig, provisional, trans, <fin>] keeps <fin> glued to originals in one segment
  const manualFin = segmentSonioxFastFrameTokens(
    [
      { text: 'Hello', is_final: true, language: 'en', translation_status: 'original' },
      { text: ' there', is_final: false, language: 'en', translation_status: 'original' },
      { text: 'สวัสดี', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
      { text: '<fin>', is_final: true },
    ],
    'en',
    false
  );
  assert.equal(manualFin.segments.length, 1);
  assert.equal(manualFin.segments[0]?.originalTokens.length, 3);
  assert.deepEqual(manualFin.segments[0]?.activeSpeechLanes, ['all']);
  assert.equal(manualFin.segments[0]?.finalizedTranslationsByLane.get('all'), 'สวัสดี');

  // 2. Multi-turn frame [orig1, <end>, trans1, orig2, trans2] delivers trans1 BEFORE orig2
  const multiTurn = segmentSonioxFastFrameTokens(
    [
      { text: 'Hello', is_final: true, language: 'en', translation_status: 'original' },
      { text: '<end>', is_final: true },
      { text: 'สวัสดี', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
      { text: 'Bye', is_final: true, language: 'en', translation_status: 'original' },
      { text: 'บาย', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
    ],
    'en',
    true
  );
  assert.equal(multiTurn.segments.length, 2);
  assert.equal(multiTurn.segments[0]?.originalTokens.map((t) => t.text).join(''), 'Hello<end>');
  assert.equal(multiTurn.segments[0]?.finalizedTranslationsByLane.get('partner'), 'สวัสดี');
  assert.equal(multiTurn.segments[1]?.originalTokens.map((t) => t.text).join(''), 'Bye');
  assert.equal(multiTurn.segments[1]?.finalizedTranslationsByLane.get('partner'), 'บาย');

  // 3. Stateful lastLane + Thai script fallback prevents untagged punctuation/digits leaking to 'partner'
  const thaiFrame = segmentSonioxFastFrameTokens(
    [
      // Untagged Thai script token (no tok.language)
      { text: 'ไปกันเถอะ', is_final: true, translation_status: 'original' },
      { text: "Let's go", is_final: true, translation_status: 'translation' },
    ],
    'en',
    true,
    'partner'
  );
  assert.equal(thaiFrame.lastLane, 'th');
  assert.deepEqual(thaiFrame.segments[0]?.activeSpeechLanes, ['th']);

  // Next frame has only untagged punctuation/digits translation -> stays in persisted 'th' lane
  const punctOnlyFrame = segmentSonioxFastFrameTokens(
    [
      { text: ' 500!', is_final: true, translation_status: 'translation' },
    ],
    'en',
    true,
    thaiFrame.lastLane
  );
  assert.equal(punctOnlyFrame.lastLane, 'th');
  assert.equal(punctOnlyFrame.segments[0]?.finalizedTranslationsByLane.get('th'), ' 500!');
  assert.equal(punctOnlyFrame.segments[0]?.finalizedTranslationsByLane.has('partner'), false);

  // 4. Leading trailing-translation frame [late_trans1, orig2, trans2] flushes late_trans1
  //    in segment 0 (no activeSpeechLanes) BEFORE orig2 opens segment 1
  const leadingTransFrame = segmentSonioxFastFrameTokens(
    [
      { text: 'ครับ', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
      { text: 'Next turn', is_final: true, language: 'en', translation_status: 'original' },
      { text: 'ตาถัดไป', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
    ],
    'en',
    true
  );
  assert.equal(leadingTransFrame.segments.length, 2);
  assert.deepEqual(leadingTransFrame.segments[0]?.originalTokens, []);
  assert.deepEqual(leadingTransFrame.segments[0]?.activeSpeechLanes, []);
  assert.equal(leadingTransFrame.segments[0]?.finalizedTranslationsByLane.get('partner'), 'ครับ');
  assert.equal(leadingTransFrame.segments[1]?.originalTokens.map((t) => t.text).join(''), 'Next turn');
  assert.deepEqual(leadingTransFrame.segments[1]?.activeSpeechLanes, ['partner']);
  assert.equal(leadingTransFrame.segments[1]?.finalizedTranslationsByLane.get('partner'), 'ตาถัดไป');

  // Mid-turn interleaved [orig1, trans1, orig2, trans2] stays in a single segment (no boundary)
  const midTurnFrame = segmentSonioxFastFrameTokens(
    [
      { text: 'I want', is_final: true, language: 'en', translation_status: 'original' },
      { text: 'ฉันอยาก', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
      { text: ' coffee', is_final: true, language: 'en', translation_status: 'original' },
      { text: 'กาแฟ', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
    ],
    'en',
    true
  );
  assert.equal(midTurnFrame.segments.length, 1);
  assert.equal(midTurnFrame.segments[0]?.originalTokens.map((t) => t.text).join(''), 'I want coffee');
  assert.equal(midTurnFrame.segments[0]?.finalizedTranslationsByLane.get('partner'), 'ฉันอยากกาแฟ');
});

test('FastLiveTranslationCoordinator uses bounded settle/wait windows on immediateFinalize instead of 0ms drop', () => {
  assert.equal(FAST_TRANSLATION_TRAILING_SETTLE_MS, 80);
  assert.equal(FAST_TRANSLATION_MAX_SETTLE_MS, 260);
  assert.equal(FAST_MANUAL_FINALIZE_SETTLE_MS, 220);
  assert.equal(FAST_MANUAL_FINALIZE_MAX_SETTLE_MS, 600);
  assert.equal(FAST_MANUAL_FINALIZE_WAIT_EMPTY_MS, 900);

  const h = createCoordinatorHarness();

  // Case 1: Manual <fin> arrives BEFORE translation tokens (arriving 180ms later, plus trailing chunk)
  h.coordinator.noteInputEmitted('all', 1, { sourceLang: 'en', targetLang: 'th' });
  h.coordinator.onTurnDispatched({
    laneId: 'all',
    turnId: 1,
    sourceLang: 'en',
    targetLang: 'th',
    immediateFinalize: true,
  });
  // Must NOT immediately drop at 0ms
  assert.deepEqual(h.events, []);

  h.advance(180);
  h.coordinator.pushTranslationDelta('all', 'สวัสดี');
  h.advance(100);
  h.coordinator.pushTranslationDelta('all', 'ครับ');
  h.advance(FAST_MANUAL_FINALIZE_SETTLE_MS + 10);

  assert.deepEqual(h.events, [
    'out:1:สวัสดี',
    'tts-start:1:th:สวัสดี',
    'out:1:ครับ',
    'tts-append:1:ครับ',
    'tts-finish:1:สวัสดีครับ',
  ]);

  // Case 2: Late post-<fin> translation arriving at 700ms STILL gets its full trailing settle window
  h.events.length = 0;
  h.coordinator.noteInputEmitted('all', 2, { sourceLang: 'th', targetLang: 'en' });
  h.coordinator.onTurnDispatched({
    laneId: 'all',
    turnId: 2,
    sourceLang: 'th',
    targetLang: 'en',
    immediateFinalize: true,
  });
  h.advance(700);
  h.coordinator.pushTranslationDelta('all', 'See you');
  h.advance(100);
  h.coordinator.pushTranslationDelta('all', ' tomorrow');
  h.advance(FAST_MANUAL_FINALIZE_SETTLE_MS + 10);
  assert.deepEqual(h.events, [
    'out:2:See you',
    'tts-start:2:en:See you',
    'out:2: tomorrow',
    'tts-append:2: tomorrow',
    'tts-finish:2:See you tomorrow',
  ]);

  // Case 3: Manual <fin> with zero translation settles empty cleanly at 900ms
  h.events.length = 0;
  h.coordinator.noteInputEmitted('all', 3, { sourceLang: 'en', targetLang: 'th' });
  h.coordinator.onTurnDispatched({
    laneId: 'all',
    turnId: 3,
    sourceLang: 'en',
    targetLang: 'th',
    immediateFinalize: true,
  });
  h.advance(FAST_MANUAL_FINALIZE_WAIT_EMPTY_MS - 50);
  assert.deepEqual(h.events, []);
  h.advance(60);
  assert.deepEqual(h.events, ['empty:3']);
});

test('FastLiveTranslationCoordinator seals dispatched turns on echo-held speech, prioritizes suppressEchoUntilMs, and drops stale idle tokens', () => {
  const h = createCoordinatorHarness();

  // 1. Real Turn 1 dispatches and enters trailing settle
  h.coordinator.noteLaneSpeechActivity('partner');
  h.coordinator.noteInputEmitted('partner', 1, { sourceLang: 'en', targetLang: 'th' });
  h.coordinator.pushTranslationDelta('partner', 'สวัสดี');
  h.coordinator.onTurnDispatched({
    laneId: 'partner',
    turnId: 1,
    sourceLang: 'en',
    targetLang: 'th',
  });
  assert.deepEqual(h.events, ['out:1:สวัสดี', 'tts-start:1:th:สวัสดี']);

  // 2. Echo-held Turn 2 starts speaking 50ms later (no noteInputEmitted yet!) -> noteLaneSpeechActivity seals Turn 1
  h.advance(50);
  h.coordinator.noteLaneSpeechActivity('partner');
  assert.deepEqual(h.events, [
    'out:1:สวัสดี',
    'tts-start:1:th:สวัสดี',
    'tts-finish:1:สวัสดี',
  ]);

  // Turn 2's translation accumulates silently (not attached to Turn 1, not emitted while held)
  h.coordinator.pushTranslationDelta('partner', 'เสียงสะท้อน');
  assert.equal(h.events.length, 3);

  // Turn 2 drops as echo -> clears pending and suppresses trailing echo tokens
  h.coordinator.noteEchoDropped('partner');
  h.advance(100);
  h.coordinator.pushTranslationDelta('partner', 'เพิ่มเติม');
  assert.equal(h.events.length, 3);

  // 3. Orphaned late translation arriving while lane is completely idle (after suppression expires) is discarded
  h.advance(600);
  h.coordinator.pushTranslationDelta('partner', 'stale leftover from prior turn');
  h.coordinator.noteInputEmitted('partner', 2, { sourceLang: 'en', targetLang: 'th' });
  // Must NOT flush 'stale leftover from prior turn' onto Turn 2!
  assert.equal(h.events.length, 3);

  // 4. Stale held pendingTranslation older than FAST_IDLE_PENDING_STALE_MS is discarded at noteInputEmitted
  h.coordinator.noteEchoDropped('th');
  h.advance(500);
  h.coordinator.noteLaneSpeechActivity('th');
  h.coordinator.pushTranslationDelta('th', 'very old held translation');
  h.advance(FAST_IDLE_PENDING_STALE_MS + 100);
  h.coordinator.noteInputEmitted('th', 3, { sourceLang: 'th', targetLang: 'en' });
  assert.equal(h.events.length, 3);
});

test('extractSimultaneousStartChunk releases early on clause punctuation, splits Latin phrases at word boundaries, and keeps Thai graphemes intact', () => {
  assert.equal(DEFAULT_SIMULTANEOUS_MIN_START_CHARS, 22);
  assert.equal(SIMULTANEOUS_PUNCT_MIN_COMPACT_CHARS, 8);

  // Empty/whitespace returns no emit
  assert.deepEqual(extractSimultaneousStartChunk('', 'th'), {
    emit: '',
    remainder: '',
  });
  assert.deepEqual(extractSimultaneousStartChunk('   ', 'en'), {
    emit: '',
    remainder: '   ',
  });

  // Early clause comma release once prefix has >= 8 compact letters (Thai)
  const thaiComma = extractSimultaneousStartChunk(
    'สวัสดีครับ, ไปกินข้าวกันไหม',
    'th'
  );
  assert.equal(thaiComma.emit, 'สวัสดีครับ, ');
  assert.equal(thaiComma.remainder, 'ไปกินข้าวกันไหม');

  // Short clause punctuation (< 8 compact chars) does NOT early-release a comma,
  // but a complete short sentence ending in .!? may release.
  const shortComma = extractSimultaneousStartChunk(
    'Hi, there friend',
    'en'
  );
  assert.equal(shortComma.emit, '');
  assert.equal(shortComma.remainder, 'Hi, there friend');
  assert.equal(shortComma.emit.endsWith(','), false);
  const shortSentence = extractSimultaneousStartChunk(
    'OK! Then we should go',
    'en'
  );
  assert.equal(shortSentence.emit, 'OK! ');
  assert.equal(shortSentence.remainder, 'Then we should go');

  // Decimal point is never treated as a sentence release
  assert.deepEqual(extractSimultaneousStartChunk('3.14', 'en', 20), {
    emit: '',
    remainder: '3.14',
  });

  // English / Estonian phrase boundary once >= minStartChars (whitespace split)
  const english = extractSimultaneousStartChunk(
    'Let us go to the market today',
    'th'
  );
  assert.ok(english.emit.length >= DEFAULT_SIMULTANEOUS_MIN_START_CHARS);
  assert.equal(english.emit + english.remainder, 'Let us go to the market today');
  assert.equal(english.emit.endsWith(' ') || english.emit + english.remainder === english.emit, true);
  assert.equal(english.remainder.trim().includes(' '), false);

  const estonian = extractSimultaneousStartChunk(
    'Palun räägi veel veidi aeglasemalt täna',
    'en'
  );
  assert.ok(estonian.emit.length >= DEFAULT_SIMULTANEOUS_MIN_START_CHARS);
  assert.equal(
    estonian.emit + estonian.remainder,
    'Palun räägi veel veidi aeglasemalt täna'
  );
  assert.equal(estonian.remainder.trim().includes(' '), false);

  // Thai grapheme safety: never leave trailing leading vowel orphaned or split
  // immediately before a combining tone/vowel mark.
  const thaiMax = Math.max(DEFAULT_SIMULTANEOUS_MIN_START_CHARS + 12, 36);
  const leadingVowelPending = 'ก'.repeat(thaiMax - 1) + 'เ' + 'ก' + 'ข';
  const leadingSplit = extractSimultaneousStartChunk(leadingVowelPending, 'th');
  assert.equal(leadingSplit.emit.endsWith('เ'), false, 'Must not orphan leading vowel');
  assert.equal(leadingSplit.emit.endsWith('เก'), true);
  assert.equal(leadingSplit.remainder, 'ข');

  const combiningPending = 'ก'.repeat(thaiMax) + '\u0E31' + 'ข';
  const combiningSplit = extractSimultaneousStartChunk(combiningPending, 'th');
  assert.equal(combiningSplit.emit.endsWith('\u0E31'), true);
  assert.equal(combiningSplit.remainder, 'ข');
});

test('FastLiveTranslationCoordinator streams simultaneous TTS mid-utterance before dispatch, never re-starts at dispatch, and finishes once', () => {
  const h = createCoordinatorHarness({ simultaneousEnabled: true });

  h.coordinator.noteInputEmitted('partner', 1, {
    sourceLang: 'en',
    targetLang: 'th',
  });
  h.coordinator.pushTranslationDelta('partner', 'สวัสดีครับ,', {
    sourceLang: 'en',
    targetLang: 'th',
  });
  h.coordinator.pushTranslationDelta('partner', 'ไปกินข้าวด้วยกันนะ', {
    sourceLang: 'en',
    targetLang: 'th',
  });

  // Both start and append happen BEFORE onTurnDispatched
  assert.deepEqual(h.events, [
    'out:1:สวัสดีครับ,',
    'tts-start:1:th:สวัสดีครับ,',
    'out:1:ไปกินข้าวด้วยกันนะ',
    'tts-append:1:ไปกินข้าวด้วยกันนะ',
  ]);

  h.coordinator.onTurnDispatched({
    laneId: 'partner',
    turnId: 1,
    sourceLang: 'en',
    targetLang: 'th',
  });
  // No duplicate onStartTts and no duplicate append at dispatch
  assert.equal(h.events.filter((e) => e.startsWith('tts-start:1')).length, 1);
  assert.equal(h.events.filter((e) => e.startsWith('tts-append:1')).length, 1);

  // Trailing post-<end> translation delta appends once and finishes after settle
  h.advance(50);
  h.coordinator.pushTranslationDelta('partner', 'นะครับ');
  h.advance(FAST_TRANSLATION_TRAILING_SETTLE_MS + 10);
  assert.equal(h.events.filter((e) => e.startsWith('tts-finish:1')).length, 1);
  assert.equal(h.events.filter((e) => e.startsWith('tts-start:1')).length, 1);
  assert.deepEqual(
    h.events.filter((e) => e.startsWith('tts-append:1')),
    ['tts-append:1:ไปกินข้าวด้วยกันนะ', 'tts-append:1:นะครับ']
  );
  assert.equal(
    h.events[h.events.length - 1],
    'tts-finish:1:สวัสดีครับ,ไปกินข้าวด้วยกันนะนะครับ'
  );
});

test('FastLiveTranslationCoordinator never speaks echo-held simultaneous turns early, launches immediately on noteInputEmitted, and cancels open TTS on noteEchoDropped', () => {
  const h = createCoordinatorHarness({ simultaneousEnabled: true });

  // Echo-held: translation accumulates silently while activeUnheldTurnId is null
  h.coordinator.noteLaneSpeechActivity('th');
  h.coordinator.pushTranslationDelta('th', 'สวัสดีครับ,');
  assert.deepEqual(h.events, [], 'Echo-held turn must not start mid-utterance TTS');

  // Once released unheld, buffered translation flushes captions and starts TTS immediately
  h.coordinator.noteInputEmitted('th', 5, {
    sourceLang: 'th',
    targetLang: 'en',
  });
  assert.deepEqual(h.events, [
    'out:5:สวัสดีครับ,',
    'tts-start:5:en:สวัสดีครับ,',
  ]);

  // Echo drop cancels the still-open mid-turn TTS stream before clearing state
  h.coordinator.noteEchoDropped('th');
  assert.equal(h.events[h.events.length - 1], 'tts-cancel:5');
  h.advance(100);
  h.coordinator.pushTranslationDelta('th', ' trailing');
  h.advance(FAST_TRANSLATION_TRAILING_SETTLE_MS + 10);
  assert.equal(h.events.length, 3);
});

test('FastLiveTranslationCoordinator updateTuning and setSimultaneousEnabled toggle clause streaming live', () => {
  const h = createCoordinatorHarness({ simultaneousEnabled: false });

  h.coordinator.noteInputEmitted('partner', 8, {
    sourceLang: 'en',
    targetLang: 'th',
  });
  h.coordinator.pushTranslationDelta('partner', 'สวัสดีครับ,', {
    sourceLang: 'en',
    targetLang: 'th',
  });
  assert.deepEqual(h.events, ['out:8:สวัสดีครับ,']);

  h.coordinator.setSimultaneousEnabled(true);
  h.coordinator.updateTuning({
    simultaneousEnabled: true,
    simultaneousMinStartChars: 12,
  });
  h.coordinator.pushTranslationDelta('partner', ' ไปกินข้าวกันไหม', {
    sourceLang: 'en',
    targetLang: 'th',
  });
  // Turn already buffered its opening prefix before enabling, so the next delta
  // triggers a fresh start with the buffered pending translation on this push.
  assert.ok(
    h.events.some((e) => e.startsWith('tts-start:8:th:')),
    `Expected simultaneous TTS start after live toggle, got ${JSON.stringify(h.events)}`
  );
  assert.ok(h.events.some((e) => e.startsWith('tts-append:8:')));
});

test('hasTargetScriptForFastRelease and Fast Live validators pass loanwords and catch echoes/directives/bloat', () => {
  // 0ms release on target script & numeric turns
  assert.equal(hasTargetScriptForFastRelease('สวัสดี', 'th'), true);
  assert.equal(hasTargetScriptForFastRelease('Hello', 'en'), true);
  assert.equal(hasTargetScriptForFastRelease('Tere', 'et'), true);
  assert.equal(hasTargetScriptForFastRelease('500', 'th'), true);

  // Hold zero-target-script leading loanword / same-language echo without killing mid-stream
  assert.equal(hasTargetScriptForFastRelease('Grab', 'th'), false);
  assert.equal(
    isInvalidFastTranslationMidStream({
      outputText: 'Grab',
      sourceText: 'Grab arrived already',
      targetLang: 'th',
      partnerLang: 'en',
    }),
    false
  );
  // Once Thai script arrives, releases cleanly and passes final validation
  assert.equal(hasTargetScriptForFastRelease('Grab มาถึงแล้ว', 'th'), true);
  assert.equal(
    isInvalidFastTranslationFinal({
      outputText: 'Grab มาถึงแล้ว',
      sourceText: 'Grab arrived already',
      targetLang: 'th',
      partnerLang: 'en',
    }),
    false
  );

  // Same-language echo caught in final validation (including 2-3 char Thai on EN/ET target)
  assert.equal(
    isInvalidFastTranslationFinal({
      outputText: 'Hello',
      sourceText: 'Hello',
      targetLang: 'th',
      partnerLang: 'en',
    }),
    true
  );
  assert.equal(
    isInvalidFastTranslationFinal({
      outputText: 'ใช่',
      sourceText: 'ใช่',
      targetLang: 'en',
      partnerLang: 'en',
    }),
    true
  );

  // Leaked directive & short-input bloat caught cleanly
  assert.equal(
    isInvalidFastTranslationMidStream({
      outputText: '[Translate English -> Thai]: Hello',
      sourceText: 'Hello',
      targetLang: 'th',
      partnerLang: 'en',
    }),
    true
  );
  assert.equal(
    isInvalidFastTranslationFinal({
      outputText:
        'This is an unexpectedly long rambling explanation that goes far beyond ninety-five characters for a two-word input.',
      sourceText: 'ใช่',
      targetLang: 'en',
      partnerLang: 'en',
    }),
    true
  );
});

test('segmentSonioxFastFrameTokens drops translation tokens with explicit third-language source_language while keeping ET fi/en Latin exemption', () => {
  const filtered = segmentSonioxFastFrameTokens(
    [
      { text: 'Hello', is_final: true, language: 'en', translation_status: 'original' },
      {
        text: 'Xin chào',
        is_final: true,
        language: 'vi',
        source_language: 'vi',
        translation_status: 'translation',
      },
      {
        text: 'Gracias',
        is_final: true,
        language: 'es',
        source_language: 'es',
        translation_status: 'translation',
      },
      {
        text: 'สวัสดี',
        is_final: true,
        language: 'th',
        source_language: 'en',
        translation_status: 'translation',
      },
      { text: '<end>', is_final: true },
    ],
    'en',
    true
  );
  assert.equal(filtered.segments.length, 1);
  assert.equal(
    filtered.segments[0]?.finalizedTranslationsByLane.get('partner'),
    'สวัสดี'
  );

  const etExempt = segmentSonioxFastFrameTokens(
    [
      {
        text: 'สวัสดี',
        is_final: true,
        language: 'th',
        source_language: 'fi',
        translation_status: 'translation',
      },
      {
        text: 'Hello',
        is_final: true,
        language: 'et',
        source_language: 'th',
        translation_status: 'translation',
      },
      {
        text: 'Привет',
        is_final: true,
        language: 'th',
        source_language: 'ru',
        translation_status: 'translation',
      },
    ],
    'et',
    true
  );
  assert.equal(
    etExempt.segments[0]?.finalizedTranslationsByLane.get('partner'),
    'สวัสดี'
  );
  assert.equal(
    etExempt.segments[0]?.finalizedTranslationsByLane.get('th'),
    'Hello'
  );
});

test('extractSimultaneousStartChunk never splits before Thai spacing vowels or maiyamok (ะ/า/ๆ)', () => {
  const clause = extractSimultaneousStartChunk('สวัสดีครับ,าๆ', 'th');
  assert.equal(clause.emit, 'สวัสดีครับ,าๆ');
  assert.equal(clause.remainder, '');
});

test('FastLiveTranslationCoordinator keeps a brief recently-flushed turn slot across reset/rotation and reports idle state', () => {
  const h = createCoordinatorHarness();
  assert.equal(h.coordinator.isIdle(), true);
  h.coordinator.noteInputEmitted('partner', 1, {
    sourceLang: 'en',
    targetLang: 'th',
  });
  assert.equal(h.coordinator.isIdle(), false);
  h.coordinator.pushTranslationDelta('partner', 'สวัสดี');
  h.coordinator.onTurnDispatched({
    laneId: 'partner',
    turnId: 1,
    sourceLang: 'en',
    targetLang: 'th',
  });
  assert.equal(h.coordinator.isIdle(), false);

  // Simulate onSttStreamReset: flushAll() finalizes turn 1, reset() preserves its brief slot.
  h.coordinator.flushAll();
  h.coordinator.reset();
  assert.equal(h.coordinator.isIdle(), true);
  h.events.length = 0;
  h.coordinator.pushTranslationDelta('partner', 'ครับ', {
    sourceLang: 'en',
    targetLang: 'th',
  });
  assert.deepEqual(h.events, ['out:1:ครับ']);
  // After the brief window expires, stale orphans are still discarded.
  h.advance(FAST_RECENTLY_FLUSHED_TURN_MS + 10);
  h.coordinator.pushTranslationDelta('partner', 'late', {
    sourceLang: 'en',
    targetLang: 'th',
  });
  assert.deepEqual(h.events, ['out:1:ครับ']);
});

test('parseSonioxTtsServerMessage tolerates malformed root/nested timestamps, invalid fields, and empty values', () => {
  for (const raw of ['', 'null', '[]', '"text"', '123', 'true', '{bad']) {
    assert.equal(parseSonioxTtsServerMessage(raw), null, `raw=${raw}`);
  }

  const defaults = parseSonioxTtsServerMessage(
    JSON.stringify({
      stream_id: 42,
      audio: '',
      audio_end: 'true',
      terminated: 1,
      error_code: null,
      error_type: '   ',
      error_message: 123,
      timestamps: { character_start_times_seconds: [0] },
    })
  );
  assert.ok(defaults);
  assert.equal(defaults.streamId, '');
  assert.equal(defaults.audio, undefined);
  assert.equal(defaults.audioEnd, false);
  assert.equal(defaults.terminated, false);
  assert.equal(defaults.errorCode, undefined);
  assert.equal(defaults.errorType, undefined);
  assert.equal(defaults.errorMessage, undefined);
  // Root timestamps are absent, so the nested valid start array is still picked up.
  assert.deepEqual(defaults.characterStartTimesSeconds, [0]);
  assert.equal('characterEndTimesSeconds' in defaults, false);

  const errors = parseSonioxTtsServerMessage(
    JSON.stringify({
      stream_id: 's1',
      audio: 'QUJD',
      error_code: 0,
      error_type: '  invalid_stream_state  ',
      error_message: '  duplicate stream  ',
    })
  );
  assert.equal(errors?.errorCode, 0);
  assert.equal(errors?.errorType, 'invalid_stream_state');
  assert.equal(errors?.errorMessage, 'duplicate stream');
  const nonFiniteError = parseSonioxTtsServerMessage(
    '{"error_code":1e999,"error_type":5,"error_message":"x","stream_id":"s"}'
  );
  assert.equal(nonFiniteError?.errorCode, undefined);
  assert.equal(nonFiniteError?.errorType, undefined);
  assert.equal(nonFiniteError?.errorMessage, 'x');

  // Root timestamp arrays win over nested values; mixed entries filter to finite numbers.
  const mixedRoot = parseSonioxTtsServerMessage(
    JSON.stringify({
      stream_id: 's2',
      character_start_times_seconds: [0, 'bad', null, true, 0.25, -1],
      character_end_times_seconds: [],
      timestamps: {
        character_start_times_seconds: [9],
        character_end_times_seconds: [9],
      },
    })
  );
  assert.deepEqual(mixedRoot?.characterStartTimesSeconds, [0, 0.25, -1]);
  assert.equal(mixedRoot?.characterEndTimesSeconds, undefined);

  // Null root timestamp falls back to nested, while malformed root type blocks fallback.
  const nullRoot = parseSonioxTtsServerMessage(
    JSON.stringify({
      character_start_times_seconds: null,
      timestamps: {
        character_start_times_seconds: [0.1, 0.2],
        character_end_times_seconds: [0.2, 0.3],
      },
    })
  );
  assert.deepEqual(nullRoot?.characterStartTimesSeconds, [0.1, 0.2]);
  assert.deepEqual(nullRoot?.characterEndTimesSeconds, [0.2, 0.3]);
  const badRoot = parseSonioxTtsServerMessage(
    JSON.stringify({
      character_start_times_seconds: [],
      timestamps: {
        character_start_times_seconds: [0.1],
      },
    })
  );
  assert.equal(badRoot?.characterStartTimesSeconds, undefined);

  // Invalid nested timestamp containers are ignored without throwing.
  const nestedArray = parseSonioxTtsServerMessage(
    JSON.stringify({ timestamps: [1, 2], character_end_times_seconds: [0.5] })
  );
  assert.deepEqual(nestedArray?.characterEndTimesSeconds, [0.5]);
  const nestedNoise = parseSonioxTtsServerMessage(
    JSON.stringify({
      timestamps: {
        character_start_times_seconds: ['x', null],
        character_end_times_seconds: [],
      },
    })
  );
  assert.equal(nestedNoise?.characterStartTimesSeconds, undefined);
  assert.equal(nestedNoise?.characterEndTimesSeconds, undefined);
});

test('segmentSonioxFastFrameTokens handles multi-boundary bursts, non-final leading translations, and empty-text tokens', () => {
  // After a boundary, finalized translations attach to the pre-boundary segment; a second
  // boundary then flushes a separate bare-boundary segment carrying post-boundary translations.
  const doubleBoundary = segmentSonioxFastFrameTokens(
    [
      { text: 'Hello', is_final: true, language: 'en', translation_status: 'original' },
      { text: '<end>', is_final: true },
      {
        text: 'สวัสดี',
        is_final: true,
        language: 'th',
        source_language: 'en',
        translation_status: 'translation',
      },
      { text: '<end>', is_final: true },
      {
        text: 'บาย',
        is_final: true,
        language: 'th',
        source_language: 'en',
        translation_status: 'translation',
      },
    ],
    'en',
    true
  );
  assert.equal(doubleBoundary.segments.length, 2);
  assert.equal(
    doubleBoundary.segments[0]?.originalTokens.map((t) => t.text).join(''),
    'Hello<end>'
  );
  assert.deepEqual(doubleBoundary.segments[0]?.activeSpeechLanes, ['partner']);
  assert.equal(
    doubleBoundary.segments[0]?.finalizedTranslationsByLane.get('partner'),
    'สวัสดี'
  );
  assert.equal(
    doubleBoundary.segments[1]?.originalTokens.map((t) => t.text).join(''),
    '<end>'
  );
  assert.deepEqual(doubleBoundary.segments[1]?.activeSpeechLanes, []);
  assert.equal(
    doubleBoundary.segments[1]?.finalizedTranslationsByLane.get('partner'),
    'บาย'
  );

  // Consecutive boundaries without an in-between translation stay glued in one segment.
  const glued = segmentSonioxFastFrameTokens(
    [
      { text: 'Hello', is_final: true, language: 'en', translation_status: 'original' },
      { text: '<end>', is_final: true },
      {
        text: 'ยังไม่จบ',
        is_final: false,
        language: 'th',
        source_language: 'en',
        translation_status: 'translation',
      },
      { text: '<end>', is_final: true },
      { text: 'Next', is_final: true, language: 'en', translation_status: 'original' },
    ],
    'en',
    true
  );
  assert.equal(glued.segments.length, 2);
  assert.equal(
    glued.segments[0]?.originalTokens.map((t) => t.text).join(''),
    'Hello<end><end>'
  );
  assert.equal(glued.segments[0]?.finalizedTranslationsByLane.size, 0);
  assert.equal(
    glued.segments[1]?.originalTokens.map((t) => t.text).join(''),
    'Next'
  );

  // Leading finalized translation before a boundary stays with the boundary segment's
  // originals; non-speech punctuation after boundary forms an activeSpeechLanes-empty segment.
  const leadingBeforeBoundary = segmentSonioxFastFrameTokens(
    [
      {
        text: 'ครับ',
        is_final: true,
        language: 'th',
        source_language: 'en',
        translation_status: 'translation',
      },
      { text: '<end>', is_final: true },
      { text: '...', is_final: true, translation_status: 'original' },
    ],
    'en',
    false
  );
  assert.equal(leadingBeforeBoundary.segments.length, 2);
  assert.equal(
    leadingBeforeBoundary.segments[0]?.originalTokens.map((t) => t.text).join(''),
    '<end>'
  );
  assert.equal(
    leadingBeforeBoundary.segments[0]?.finalizedTranslationsByLane.get('all'),
    'ครับ'
  );
  assert.equal(
    leadingBeforeBoundary.segments[1]?.originalTokens.map((t) => t.text).join(''),
    '...'
  );
  assert.deepEqual(leadingBeforeBoundary.segments[1]?.activeSpeechLanes, []);

  // Empty-text tokens are skipped entirely, including empty translation_status entries.
  const emptyText = segmentSonioxFastFrameTokens(
    [
      { text: '', is_final: true, translation_status: 'original' },
      { text: 'Hi', is_final: true, language: 'en', translation_status: 'original' },
      { text: '', is_final: true, translation_status: 'translation' },
    ],
    'en',
    true
  );
  assert.equal(emptyText.segments.length, 1);
  assert.equal(
    emptyText.segments[0]?.originalTokens.map((t) => t.text).join(''),
    'Hi'
  );
});

test('FastLiveTranslationCoordinator locks isIdle on unopened waiting dispatch, recent slot boundary, suppress expiry, active TTS echo cancel, and multi-lane flushAll/reset', () => {
  // 1. isIdle stays false for any dispatched turn (even ttsOpened=false) so STT
  //    rotation never chops a turn still waiting for trailing translation tokens.
  const waiting = createCoordinatorHarness();
  waiting.coordinator.noteInputEmitted('th', 3, {
    sourceLang: 'th',
    targetLang: 'en',
  });
  assert.equal(waiting.coordinator.isIdle(), false);
  waiting.coordinator.onTurnDispatched({
    laneId: 'th',
    turnId: 3,
    sourceLang: 'th',
    targetLang: 'en',
  });
  assert.equal(waiting.coordinator.isIdle(), false);
  waiting.advance(100);
  waiting.coordinator.pushTranslationDelta('th', 'Hello', {
    sourceLang: 'th',
    targetLang: 'en',
  });
  assert.equal(waiting.coordinator.isIdle(), false);
  waiting.advance(FAST_TRANSLATION_TRAILING_SETTLE_MS);
  assert.equal(waiting.coordinator.isIdle(), true);

  // 2. Recently-flushed slot survives exactly FAST_RECENTLY_FLUSHED_TURN_MS across reset, then expires.
  const recent = createCoordinatorHarness();
  recent.coordinator.noteInputEmitted('partner', 1, {
    sourceLang: 'en',
    targetLang: 'th',
  });
  recent.coordinator.pushTranslationDelta('partner', 'Hi', {
    sourceLang: 'en',
    targetLang: 'th',
  });
  recent.coordinator.onTurnDispatched({
    laneId: 'partner',
    turnId: 1,
    sourceLang: 'en',
    targetLang: 'th',
  });
  recent.coordinator.flushAll();
  recent.coordinator.reset();
  recent.events.length = 0;
  recent.advance(FAST_RECENTLY_FLUSHED_TURN_MS);
  recent.coordinator.pushTranslationDelta('partner', '!', {
    sourceLang: 'en',
    targetLang: 'th',
  });
  assert.deepEqual(recent.events, ['out:1:!']);
  recent.advance(1);
  recent.coordinator.pushTranslationDelta('partner', '?', {
    sourceLang: 'en',
    targetLang: 'th',
  });
  assert.deepEqual(recent.events, ['out:1:!']);

  // 3. Echo suppress window discards deltas strictly before expiry, then recent slot opens at equality.
  const suppress = createCoordinatorHarness();
  suppress.coordinator.noteInputEmitted('partner', 1, {
    sourceLang: 'en',
    targetLang: 'th',
  });
  suppress.coordinator.pushTranslationDelta('partner', 'Hi', {
    sourceLang: 'en',
    targetLang: 'th',
  });
  suppress.coordinator.onTurnDispatched({
    laneId: 'partner',
    turnId: 1,
    sourceLang: 'en',
    targetLang: 'th',
  });
  suppress.coordinator.noteEchoDropped('partner');
  suppress.events.length = 0;
  suppress.advance(FAST_ECHO_SUPPRESS_WINDOW_MS - 1);
  suppress.coordinator.pushTranslationDelta('partner', ' suppressed', {
    sourceLang: 'en',
    targetLang: 'th',
  });
  assert.deepEqual(suppress.events, []);
  suppress.advance(1);
  suppress.coordinator.pushTranslationDelta('partner', ' exposed', {
    sourceLang: 'en',
    targetLang: 'th',
  });
  assert.deepEqual(suppress.events, ['out:1: exposed']);

  // 4. noteEchoDropped cancels an actively opened mid-turn TTS stream and clears state.
  const activeTts = createCoordinatorHarness({ simultaneousEnabled: true });
  activeTts.coordinator.noteInputEmitted('th', 5, {
    sourceLang: 'th',
    targetLang: 'en',
  });
  activeTts.coordinator.pushTranslationDelta(
    'th',
    'Let us go to the market today, then',
    { sourceLang: 'th', targetLang: 'en' }
  );
  assert.ok(
    activeTts.events.some((e) => e.startsWith('tts-start:5:')),
    `expected simultaneous TTS to open, got ${JSON.stringify(activeTts.events)}`
  );
  activeTts.coordinator.noteEchoDropped('th');
  assert.ok(activeTts.events.includes('tts-cancel:5'));
  assert.equal(activeTts.coordinator.isIdle(), true);

  // 5. immediateFinalize empty wait timer settles empty exactly at FAST_MANUAL_FINALIZE_WAIT_EMPTY_MS.
  const emptyWait = createCoordinatorHarness();
  emptyWait.coordinator.noteInputEmitted('all', 7, {
    sourceLang: 'en',
    targetLang: 'th',
  });
  emptyWait.coordinator.onTurnDispatched({
    laneId: 'all',
    turnId: 7,
    sourceLang: 'en',
    targetLang: 'th',
    immediateFinalize: true,
  });
  emptyWait.advance(FAST_MANUAL_FINALIZE_WAIT_EMPTY_MS - 1);
  assert.deepEqual(emptyWait.events, []);
  emptyWait.advance(1);
  assert.deepEqual(emptyWait.events, ['empty:7']);

  // 6. Multi-lane flushAll finishes every dispatched turn; reset preserves each recent slot briefly.
  const multi = createCoordinatorHarness();
  multi.coordinator.noteInputEmitted('partner', 1, {
    sourceLang: 'en',
    targetLang: 'th',
  });
  multi.coordinator.pushTranslationDelta('partner', 'Hi', {
    sourceLang: 'en',
    targetLang: 'th',
  });
  multi.coordinator.onTurnDispatched({
    laneId: 'partner',
    turnId: 1,
    sourceLang: 'en',
    targetLang: 'th',
  });
  multi.coordinator.noteInputEmitted('th', 2, {
    sourceLang: 'th',
    targetLang: 'en',
  });
  multi.coordinator.pushTranslationDelta('th', 'Hello', {
    sourceLang: 'th',
    targetLang: 'en',
  });
  multi.coordinator.onTurnDispatched({
    laneId: 'th',
    turnId: 2,
    sourceLang: 'th',
    targetLang: 'en',
  });
  multi.events.length = 0;
  multi.coordinator.flushAll();
  assert.deepEqual(multi.events, ['tts-finish:1:Hi', 'tts-finish:2:Hello']);
  assert.equal(multi.coordinator.isIdle(), true);
  multi.coordinator.reset();
  multi.events.length = 0;
  multi.coordinator.pushTranslationDelta('partner', ' again', {
    sourceLang: 'en',
    targetLang: 'th',
  });
  multi.coordinator.pushTranslationDelta('th', ' more', {
    sourceLang: 'th',
    targetLang: 'en',
  });
  assert.deepEqual(multi.events, ['out:1: again', 'out:2: more']);
  multi.advance(FAST_RECENTLY_FLUSHED_TURN_MS + 1);
  multi.coordinator.pushTranslationDelta('partner', ' stale', {
    sourceLang: 'en',
    targetLang: 'th',
  });
  assert.deepEqual(multi.events, ['out:1: again', 'out:2: more']);
});

test('extractSimultaneousStartChunk custom minStartChars, decimal fallback split, and extended Thai cut markets', () => {
  // Custom minStartChars enables fallback word-boundary streaming once reached.
  assert.deepEqual(extractSimultaneousStartChunk('Hello world', 'en', 5), {
    emit: 'Hello ',
    remainder: 'world',
  });
  assert.deepEqual(extractSimultaneousStartChunk('Hello world', 'en', 5.9), {
    emit: 'Hello ',
    remainder: 'world',
  });
  assert.deepEqual(extractSimultaneousStartChunk('Hello world', 'en', 0), {
    emit: '',
    remainder: 'Hello world',
  });
  assert.deepEqual(extractSimultaneousStartChunk('Hello world', 'en', Number.NaN), {
    emit: '',
    remainder: 'Hello world',
  });
  assert.deepEqual(extractSimultaneousStartChunk('Hello world', 'en', -3), {
    emit: '',
    remainder: 'Hello world',
  });

  // Break exactly at the minimum threshold.
  assert.deepEqual(extractSimultaneousStartChunk('abc de', 'en', 4), {
    emit: 'abc ',
    remainder: 'de',
  });
  assert.deepEqual(extractSimultaneousStartChunk('Hi,bye', 'en', 2), {
    emit: 'Hi,',
    remainder: 'bye',
  });

  // Early loop skips decimal points, but the custom-minStart fallback streaming splitter
  // still breaks on the period, producing "3." / "14".
  assert.deepEqual(extractSimultaneousStartChunk('3.14 km', 'en', 2), {
    emit: '3.14 ',
    remainder: 'km',
  });
  assert.deepEqual(extractSimultaneousStartChunk('3.14', 'en', 2), {
    emit: '3.',
    remainder: '14',
  });
  assert.deepEqual(extractSimultaneousStartChunk('3.14', 'en'), {
    emit: '',
    remainder: '3.14',
  });

  // Raising minStartChars raises thaiMaxChars floor: 30 -> max(42,36)=42.
  const longThai = `${'ก'.repeat(41)}เกข`;
  const thaiSplit = extractSimultaneousStartChunk(longThai, 'th', 30);
  assert.equal(thaiSplit.emit, `${'ก'.repeat(41)}เก`);
  assert.equal(thaiSplit.remainder, 'ข');
});

test('isInvalidFastTranslationFinal enforces exact Thai-echo, short-input bloat, and verbatim-echo boundaries', () => {
  assert.equal(
    isInvalidFastTranslationFinal({
      outputText: '   ',
      sourceText: '',
      targetLang: 'th',
      partnerLang: 'en',
    }),
    true
  );
  // Pure 2-char Thai echo rejected on non-Thai target; single Thai char passes.
  assert.equal(
    isInvalidFastTranslationFinal({
      outputText: 'ใช่',
      sourceText: 'yes',
      targetLang: 'en',
      partnerLang: 'en',
    }),
    true
  );
  // Non-Thai target outputs dominated by Thai script are now also rejected by
  // evaluateTranslationGuardrail script purity (even for 1-2 Thai chars).
  assert.equal(
    isInvalidFastTranslationFinal({
      outputText: 'ก',
      sourceText: 'a',
      targetLang: 'en',
      partnerLang: 'en',
    }),
    true
  );
  assert.equal(
    isInvalidFastTranslationFinal({
      outputText: 'ใช่ OK',
      sourceText: 'yes ok',
      targetLang: 'en',
      partnerLang: 'en',
    }),
    true
  );
  // Short-input bloat / guardrail length-ratio boundary: compact source <=8 and output >95 chars
  // is rejected; evaluateTranslationGuardrail now also rejects these high expansion ratios earlier.
  const source8 = 'abcdefgh';
  const source9 = 'abcdefghi';
  // Varied Thai script (not a 3x repeated loop tail) at the exact 95/96 char boundary.
  const variedThai = (len: number) =>
    Array.from(
      { length: len },
      (_, i) => String.fromCharCode(0x0e01 + ((i * 7 + Math.floor(i / 5)) % 58))
    ).join('');
  const out95 = variedThai(95);
  const out96 = variedThai(96);
  assert.equal(
    isInvalidFastTranslationFinal({
      outputText: out95,
      sourceText: source8,
      targetLang: 'th',
      partnerLang: 'en',
    }),
    true
  );
  assert.equal(
    isInvalidFastTranslationFinal({
      outputText: out96,
      sourceText: source8,
      targetLang: 'th',
      partnerLang: 'en',
    }),
    true
  );
  assert.equal(
    isInvalidFastTranslationFinal({
      outputText: out96,
      sourceText: source9,
      targetLang: 'th',
      partnerLang: 'en',
    }),
    true
  );
  // Verbatim echo rejection only triggers for >=4 src compact chars.
  assert.equal(
    isInvalidFastTranslationFinal({
      outputText: 'yes',
      sourceText: 'yes',
      targetLang: 'th',
      partnerLang: 'en',
    }),
    false
  );
  assert.equal(
    isInvalidFastTranslationFinal({
      outputText: 'hello',
      sourceText: 'hello',
      targetLang: 'th',
      partnerLang: 'en',
    }),
    true
  );
});

test('Fast Live validators reject Thai/Latin repetition loops mid-stream and final while keeping valid prefixes/loanwords', () => {
  for (const bad of [
    'โอเค โอเค โอเค',
    'โอเค, โอเค, โอเค',
    'ครับ โอเค โอเค โอเค',
    'Huh? Huh? Huh? Huh?',
    'thank you thank you thank you',
  ]) {
    assert.equal(
      isInvalidFastTranslationMidStream({
        outputText: bad,
        sourceText: 'Okay',
        targetLang: 'th',
        partnerLang: 'en',
      }),
      true,
      `midstream loop must be rejected: ${bad}`
    );
    assert.equal(
      isInvalidFastTranslationFinal({
        outputText: bad,
        sourceText: 'Okay',
        targetLang: 'th',
        partnerLang: 'en',
      }),
      true,
      `final loop must be rejected: ${bad}`
    );
  }
  for (const good of ['โอเค', 'Grab ครับ', 'สวัสดีครับ', 'Thank you', 'Okay']) {
    assert.equal(
      isInvalidFastTranslationMidStream({
        outputText: good,
        sourceText: 'Okay',
        targetLang: 'th',
        partnerLang: 'en',
      }),
      false,
      `valid prefix must pass midstream: ${good}`
    );
  }
  // Final applies evaluateTranslationGuardrail in addition to loop checks.
  assert.equal(
    isInvalidFastTranslationFinal({
      outputText: 'As an AI, I cannot translate that.',
      sourceText: 'Hello',
      targetLang: 'th',
      partnerLang: 'en',
    }),
    true
  );
});

test('Fast Live validators exempt faithful source-driven repeated interjections but keep mismatched loops rejected', () => {
  const faithfulRepeated: Array<[string, string]> = [
    ['No, no, no!', 'ไม่ ไม่ ไม่!'],
    ['No, no, no!', 'ไม่ ไม่ ไม่ ครับ'],
    ['No, no, no!', 'ไม่ไม่ไม่'],
    ['Yes, yes, yes!', 'ครับ ครับ ครับ'],
    ['Yes, yes, yes!', 'ใช่ใช่ใช่'],
    ['Yes, yes, yes!', 'ครับครับครับ'],
    ['No, no, no, no!', 'ไม่ ไม่ ไม่ ไม่!'],
    ["Wait, wait, wait, I'm coming", 'รอเดี๋ยว รอเดี๋ยว รอเดี๋ยว ฉันกำลังไป'],
  ];
  for (const [sourceText, outputText] of faithfulRepeated) {
    assert.equal(
      isInvalidFastTranslationMidStream({
        outputText,
        sourceText,
        targetLang: 'th',
        partnerLang: 'en',
      }),
      false,
      `midstream faithful repeated interjection must pass: ${sourceText} -> ${outputText}`
    );
    assert.equal(
      isInvalidFastTranslationFinal({
        outputText,
        sourceText,
        targetLang: 'th',
        partnerLang: 'en',
      }),
      false,
      `final faithful repeated interjection must pass: ${sourceText} -> ${outputText}`
    );
  }
  // Embedded repeated interjection translated to English passes final validation.
  assert.equal(
    isInvalidFastTranslationFinal({
      outputText: "No, no, no, don't go",
      sourceText: 'ไม่ ไม่ ไม่ อย่าไป',
      targetLang: 'en',
      partnerLang: 'en',
    }),
    false
  );
  // More output repetitions than the source run, or a non-matching source span,
  // must still be rejected as decoder loops.
  assert.equal(
    isInvalidFastTranslationMidStream({
      outputText: 'ไม่ ไม่ ไม่ ไม่!',
      sourceText: 'No, no, no!',
      targetLang: 'th',
      partnerLang: 'en',
    }),
    true
  );
  assert.equal(
    isInvalidFastTranslationFinal({
      outputText: 'ไม่ ไม่ ไม่',
      sourceText: 'No, no, no! yes please',
      targetLang: 'th',
      partnerLang: 'en',
    }),
    true
  );
});

test('Fast Live mid-stream detection ignores unspaced 2-scalar Thai overlaps but rejects real loops without source', () => {
  for (const good of [
    'วันนี้อากาศดีดีดีนะครับ',
    'นะนะนะ',
    'โอเค',
    'สวัสดีครับ',
  ]) {
    assert.equal(
      isInvalidFastTranslationMidStream({
        outputText: good,
        sourceText: '',
        targetLang: 'th',
        partnerLang: 'en',
      }),
      false,
      `short normal Thai phrase must pass midstream: ${good}`
    );
  }
  for (const bad of [
    'ไม่ไม่ไม่',
    'สวัสดีสวัสดีสวัสดี',
    'ครับครับครับ',
    'นะนะนะนะ',
    'นะ นะ นะ',
    'นะ, นะ, นะ',
  ]) {
    assert.equal(
      isInvalidFastTranslationMidStream({
        outputText: bad,
        sourceText: '',
        targetLang: 'th',
        partnerLang: 'en',
      }),
      true,
      `ungrounded loop must reject midstream: ${bad}`
    );
    assert.equal(
      isInvalidFastTranslationFinal({
        outputText: bad,
        sourceText: '',
        targetLang: 'th',
        partnerLang: 'en',
      }),
      true,
      `ungrounded loop must reject final: ${bad}`
    );
  }
});

test('FastLiveTranslationCoordinator scoped noteEchoDropped suppresses orphan deltas without blocking earlier valid turn deltas', () => {
  const h = createCoordinatorHarness();
  h.coordinator.noteInputEmitted('th', 1, {
    sourceLang: 'th',
    targetLang: 'en',
  });
  h.coordinator.pushTranslationDelta('th', 'Valid turn', {
    sourceLang: 'th',
    targetLang: 'en',
  });
  h.coordinator.onTurnDispatched({
    laneId: 'th',
    turnId: 1,
    sourceLang: 'th',
    targetLang: 'en',
  });
  h.coordinator.noteEchoDropped('th', 2);
  // Earlier valid dispatched turn still receives its own trailing translation delta.
  h.coordinator.pushTranslationDelta('th', ' continues', {
    sourceLang: 'th',
    targetLang: 'en',
  });
  assert.ok(
    h.events.includes('out:1: continues'),
    `expected valid dispatched turn delta, got ${JSON.stringify(h.events)}`
  );

  const orphan = createCoordinatorHarness();
  orphan.coordinator.noteInputEmitted('th', 1, {
    sourceLang: 'th',
    targetLang: 'en',
  });
  orphan.coordinator.pushTranslationDelta('th', 'Valid turn', {
    sourceLang: 'th',
    targetLang: 'en',
  });
  orphan.coordinator.onTurnDispatched({
    laneId: 'th',
    turnId: 1,
    sourceLang: 'th',
    targetLang: 'en',
  });
  orphan.coordinator.noteEchoDropped('th', 2);
  const lane = (
    orphan.coordinator as unknown as {
      lanes: Map<
        string,
        { hasActiveSpeech: boolean; pendingTranslation: string }
      >;
    }
  ).lanes.get('th');
  assert.ok(lane);
  // Simulate speech activity from the dropped echo utterance so the orphan delta
  // cannot attach to the dispatched/recent valid turn paths.
  lane.hasActiveSpeech = true;
  orphan.events.length = 0;
  orphan.coordinator.pushTranslationDelta('th', ' ORPHAN', {
    sourceLang: 'th',
    targetLang: 'en',
  });
  assert.equal(orphan.events.length, 0);
  assert.equal(lane.pendingTranslation, '');

  // Starting a genuinely new turn clears the orphan suppression window immediately.
  orphan.coordinator.noteInputEmitted('th', 3, {
    sourceLang: 'th',
    targetLang: 'en',
  });
  orphan.coordinator.pushTranslationDelta('th', 'Clean turn', {
    sourceLang: 'th',
    targetLang: 'en',
  });
  assert.ok(
    orphan.events.includes('out:3:Clean turn'),
    `expected clean new turn delta, got ${JSON.stringify(orphan.events)}`
  );
  assert.equal(
    orphan.events.some((event) => event.includes('ORPHAN')),
    false
  );
});

test('FastLiveTranslationCoordinator scoped noteEchoDropped/turn rejection preserves earlier valid TTS and blocks loop resurrection', () => {
  const h = createCoordinatorHarness({ simultaneousEnabled: true });
  h.coordinator.noteInputEmitted('th', 1, {
    sourceLang: 'th',
    targetLang: 'en',
  });
  h.coordinator.pushTranslationDelta(
    'th',
    'Let us go to the market today, then',
    { sourceLang: 'th', targetLang: 'en' }
  );
  assert.ok(h.events.some((e) => e.startsWith('tts-start:1:')));

  // Dropping an unrelated stray noise turn 2 must NOT cancel turn 1's active TTS.
  h.coordinator.noteEchoDropped('th', 2);
  assert.equal(h.events.includes('tts-cancel:1'), false);
  assert.equal(h.coordinator.isIdle(), false);

  // Dropping the owning turn 1 itself does cancel its TTS.
  h.coordinator.noteEchoDropped('th', 1);
  assert.ok(h.events.includes('tts-cancel:1'));

  // Rejected turns cannot be resurrected via the recently-flushed slot.
  const rejected = createCoordinatorHarness();
  rejected.coordinator.noteInputEmitted('partner', 1, {
    sourceLang: 'en',
    targetLang: 'th',
  });
  rejected.coordinator.pushTranslationDelta('partner', 'Hi', {
    sourceLang: 'en',
    targetLang: 'th',
  });
  rejected.coordinator.onTurnDispatched({
    laneId: 'partner',
    turnId: 1,
    sourceLang: 'en',
    targetLang: 'th',
  });
  rejected.coordinator.flushAll();
  rejected.events.length = 0;
  rejected.coordinator.noteTurnRejected('partner', 1);
  rejected.coordinator.pushTranslationDelta('partner', ' more', {
    sourceLang: 'en',
    targetLang: 'th',
  });
  assert.deepEqual(rejected.events, []);

  // Loop tokens arriving into a recently-flushed turn are swallowed.
  const loopTail = createCoordinatorHarness();
  loopTail.coordinator.noteInputEmitted('partner', 2, {
    sourceLang: 'en',
    targetLang: 'th',
  });
  loopTail.coordinator.pushTranslationDelta('partner', 'สวัสดี', {
    sourceLang: 'en',
    targetLang: 'th',
  });
  loopTail.coordinator.onTurnDispatched({
    laneId: 'partner',
    turnId: 2,
    sourceLang: 'en',
    targetLang: 'th',
  });
  loopTail.coordinator.flushAll();
  loopTail.events.length = 0;
  loopTail.coordinator.pushTranslationDelta(
    'partner',
    ' โอเค โอเค โอเค',
    { sourceLang: 'en', targetLang: 'th' }
  );
  assert.deepEqual(loopTail.events, []);
});

test('segmentSonioxFastFrameTokens splits Gathering speaker changes, preserves per-speaker translations, and resets speaker identity at boundaries', () => {
  const tokens = [
    {
      text: 'Hello ',
      is_final: true,
      language: 'en',
      speaker: '1',
      translation_status: 'original',
    },
    {
      text: 'สวัสดี',
      is_final: true,
      language: 'th',
      source_language: 'en',
      translation_status: 'translation',
    },
    {
      text: 'How are you?',
      is_final: true,
      language: 'en',
      speaker: '2',
      translation_status: 'original',
    },
    {
      text: 'สบายดีไหม',
      is_final: true,
      language: 'th',
      source_language: 'en',
      translation_status: 'translation',
    },
  ];

  // Default (splitOnSpeakerChange false) preserves the single-segment behavior.
  const unsplit = segmentSonioxFastFrameTokens(tokens, 'en', true, 'partner');
  assert.equal(unsplit.segments.length, 1);
  assert.equal(
    unsplit.segments[0]?.originalTokens.map((t) => t.text).join(''),
    'Hello How are you?'
  );

  const split = segmentSonioxFastFrameTokens(tokens, 'en', true, 'partner', {
    splitOnSpeakerChange: true,
  });
  assert.equal(split.segments.length, 2);
  assert.equal(
    split.segments[0]?.originalTokens.map((t) => t.text).join(''),
    'Hello '
  );
  assert.deepEqual(split.segments[0]?.activeSpeechLanes, ['partner']);
  assert.equal(
    split.segments[0]?.finalizedTranslationsByLane.get('partner'),
    'สวัสดี'
  );
  assert.equal(
    split.segments[1]?.originalTokens.map((t) => t.text).join(''),
    'How are you?'
  );
  assert.deepEqual(split.segments[1]?.activeSpeechLanes, ['partner']);
  assert.equal(
    split.segments[1]?.finalizedTranslationsByLane.get('partner'),
    'สบายดีไหม'
  );
  assert.equal(split.lastSpeakerByLane?.get('partner'), '2');

  // Across frames: persisted initialSpeakerByLane detects speaker 3 and flushes
  // speaker 2's late leading translation into its own segment before speaker 3.
  const crossFrame = segmentSonioxFastFrameTokens(
    [
      {
        text: 'ครับ',
        is_final: true,
        language: 'th',
        source_language: 'en',
        translation_status: 'translation',
      },
      {
        text: 'Goodbye',
        is_final: true,
        language: 'en',
        speaker: '3',
        translation_status: 'original',
      },
      {
        text: 'ลาก่อน',
        is_final: true,
        language: 'th',
        source_language: 'en',
        translation_status: 'translation',
      },
    ],
    'en',
    true,
    'partner',
    {
      splitOnSpeakerChange: true,
      initialSpeakerByLane: split.lastSpeakerByLane,
    }
  );
  assert.equal(crossFrame.segments.length, 2);
  assert.deepEqual(crossFrame.segments[0]?.originalTokens, []);
  assert.equal(
    crossFrame.segments[0]?.finalizedTranslationsByLane.get('partner'),
    'ครับ'
  );
  assert.equal(
    crossFrame.segments[1]?.originalTokens.map((t) => t.text).join(''),
    'Goodbye'
  );
  assert.equal(
    crossFrame.segments[1]?.finalizedTranslationsByLane.get('partner'),
    'ลาก่อน'
  );
  assert.equal(crossFrame.lastSpeakerByLane?.get('partner'), '3');

  // Boundary reset clears speaker tracking so the next utterance starts fresh.
  const withBoundary = segmentSonioxFastFrameTokens(
    [
      {
        text: 'Bye',
        is_final: true,
        language: 'en',
        speaker: '3',
        translation_status: 'original',
      },
      { text: '<end>', is_final: true },
    ],
    'en',
    true,
    'partner',
    {
      splitOnSpeakerChange: true,
      initialSpeakerByLane: crossFrame.lastSpeakerByLane,
    }
  );
  assert.equal(withBoundary.segments.length, 1);
  assert.equal(withBoundary.lastSpeakerByLane?.has('partner'), false);
});

test('FastLiveTranslationCoordinator clears S1 pendingTranslation on S2 start and isolates speaker-split turns', () => {
  const langs = { sourceLang: 'en', targetLang: 'th' } as const;

  // S1 translation accumulated while turn 1 is active must NEVER flush onto turn 2.
  const bleed = createCoordinatorHarness();
  bleed.coordinator.noteInputEmitted('partner', 1, langs, 'speaker-1');
  bleed.coordinator.pushTranslationDelta('partner', 'สวัสดีครับ', langs);
  assert.deepEqual(bleed.events, ['out:1:สวัสดีครับ']);

  bleed.coordinator.noteInputEmitted('partner', 2, langs, 'speaker-2');
  assert.deepEqual(
    bleed.events,
    ['out:1:สวัสดีครับ'],
    'leftover Speaker 1 pendingTranslation must be cleared, not flushed onto turn 2'
  );
  bleed.coordinator.pushTranslationDelta('partner', 'สบายดีครับ', langs);
  assert.deepEqual(bleed.events, [
    'out:1:สวัสดีครับ',
    'out:2:สบายดีครับ',
  ]);

  // A speaker-split dispatch with translation still settles cleanly when S2 starts.
  const split = createCoordinatorHarness();
  split.coordinator.noteInputEmitted('partner', 1, langs, 'speaker-1');
  split.coordinator.pushTranslationDelta('partner', 'สวัสดีครับ', langs);
  split.coordinator.onTurnDispatched({
    laneId: 'partner',
    turnId: 1,
    sourceLang: 'en',
    targetLang: 'th',
    reason: 'speaker_change',
    speakerId: 'speaker-1',
  });
  split.events.length = 0;
  split.coordinator.noteInputEmitted('partner', 2, langs, 'speaker-2');
  assert.deepEqual(split.events, ['tts-finish:1:สวัสดีครับ']);

  // Speaker 1 must not remain in the recentlyFlushed slot while Speaker 2 is active.
  const recentIsolation = createCoordinatorHarness();
  recentIsolation.coordinator.noteInputEmitted(
    'partner',
    1,
    langs,
    'speaker-1'
  );
  recentIsolation.coordinator.pushTranslationDelta(
    'partner',
    'สวัสดีครับ',
    langs
  );
  recentIsolation.coordinator.onTurnDispatched({
    laneId: 'partner',
    turnId: 1,
    sourceLang: 'en',
    targetLang: 'th',
    reason: 'speaker_change',
    speakerId: 'speaker-1',
  });
  recentIsolation.coordinator.noteInputEmitted(
    'partner',
    2,
    langs,
    'speaker-2'
  );
  recentIsolation.events.length = 0;
  recentIsolation.coordinator.noteTurnRejected('partner', 2);
  recentIsolation.coordinator.pushTranslationDelta('partner', ' late', langs);
  assert.deepEqual(recentIsolation.events, []);

  // An empty speaker-split turn becomes immediateFinalize (bounded empty wait)
  // and also finalizes immediately when Speaker 2's input arrives.
  const emptySplit = createCoordinatorHarness();
  emptySplit.coordinator.noteInputEmitted('partner', 3, langs, 'speaker-1');
  emptySplit.coordinator.onTurnDispatched({
    laneId: 'partner',
    turnId: 3,
    sourceLang: 'en',
    targetLang: 'th',
    reason: 'speaker_change',
    speakerId: 'speaker-1',
  });
  emptySplit.advance(FAST_MANUAL_FINALIZE_WAIT_EMPTY_MS - 10);
  assert.deepEqual(emptySplit.events, []);
  emptySplit.advance(20);
  assert.deepEqual(emptySplit.events, ['empty:3']);

  const immediateEmpty = createCoordinatorHarness();
  immediateEmpty.coordinator.noteInputEmitted('partner', 4, langs, 'speaker-1');
  immediateEmpty.coordinator.onTurnDispatched({
    laneId: 'partner',
    turnId: 4,
    sourceLang: 'en',
    targetLang: 'th',
    reason: 'speaker_change',
    speakerId: 'speaker-1',
  });
  immediateEmpty.coordinator.noteInputEmitted('partner', 5, langs, 'speaker-2');
  assert.deepEqual(immediateEmpty.events, ['empty:4']);
});

test('FastLiveTranslationCoordinator clears retracted provisional activity via noteLaneIdle and segmentSonioxFastFrameTokens ignores stray third-language originals', () => {
  const h = createCoordinatorHarness();

  // Stray third-language original tokens are forwarded for router telemetry/filtering
  // without marking any lane active or disturbing speaker tracking.
  const strayOnly = segmentSonioxFastFrameTokens(
    [
      { text: 'xin chào', is_final: false, language: 'vi' },
      { text: 'Gracias', is_final: true, language: 'es' },
    ],
    'en',
    true
  );
  assert.equal(strayOnly.segments.length, 1);
  assert.deepEqual(strayOnly.segments[0]?.activeSpeechLanes, []);
  const mixed = segmentSonioxFastFrameTokens(
    [
      { text: 'Hello', is_final: true, language: 'en', translation_status: 'original' },
      { text: 'xin chào', is_final: true, language: 'vi' },
      { text: '<end>', is_final: true },
    ],
    'en',
    true
  );
  assert.equal(mixed.segments.length, 1);
  assert.deepEqual(mixed.segments[0]?.activeSpeechLanes, ['partner']);
  assert.deepEqual(
    mixed.segments[0]?.originalTokens.map((tok) => tok.text),
    ['Hello', 'xin chào', '<end>']
  );

  // Provisional non-final tokens activate the lane; retraction clears it via noteLaneIdle.
  const provisional = segmentSonioxFastFrameTokens(
    [{ text: 'Hel', is_final: false, language: 'en' }],
    'en',
    true
  );
  assert.deepEqual(provisional.segments[0]?.activeSpeechLanes, ['partner']);
  for (const speechLane of provisional.segments[0]?.activeSpeechLanes ?? []) {
    h.coordinator.noteLaneSpeechActivity(speechLane);
  }
  assert.equal(h.coordinator.isIdle(), false);
  h.coordinator.noteLaneIdle('partner');
  assert.equal(h.coordinator.isIdle(), true);

  // Echo-held pending translation with no active unheld/dispatched turn is also cleared.
  h.coordinator.noteLaneSpeechActivity('th');
  h.coordinator.pushTranslationDelta('th', 'Echoed pending');
  assert.equal(h.coordinator.isIdle(), false);
  h.coordinator.noteLaneIdle('th');
  assert.equal(h.coordinator.isIdle(), true);
  h.events.length = 0;
  h.coordinator.pushTranslationDelta('th', 'stale orphan');
  assert.deepEqual(h.events, []);

  // noteLaneIdle must not clear a genuinely active unheld turn.
  h.coordinator.noteInputEmitted('th', 9, {
    sourceLang: 'th',
    targetLang: 'en',
  });
  assert.equal(h.coordinator.isIdle(), false);
  h.coordinator.noteLaneIdle('th');
  assert.equal(h.coordinator.isIdle(), false);
});

test('FastLiveTranslationCoordinator noteInputEmitted cancels an open simultaneous TTS turn before switching turns', () => {
  const h = createCoordinatorHarness({ simultaneousEnabled: true });
  h.coordinator.noteInputEmitted('th', 1, {
    sourceLang: 'th',
    targetLang: 'en',
  });
  h.coordinator.pushTranslationDelta(
    'th',
    'Let us go to the market today, then',
    { sourceLang: 'th', targetLang: 'en' }
  );
  assert.ok(
    h.events.some((event) => event.startsWith('tts-start:1:')),
    `expected turn 1 simultaneous TTS to open, got ${JSON.stringify(h.events)}`
  );

  h.coordinator.noteInputEmitted('th', 2, {
    sourceLang: 'th',
    targetLang: 'en',
  });
  const cancelIndex = h.events.indexOf('tts-cancel:1');
  assert.ok(
    cancelIndex >= 0,
    `expected turn 1 TTS cancellation, got ${JSON.stringify(h.events)}`
  );
  const turn2StartIndex = h.events.findIndex((event) =>
    event.startsWith('tts-start:2:')
  );
  assert.ok(
    turn2StartIndex === -1 || cancelIndex < turn2StartIndex,
    `turn 1 TTS must cancel before turn 2 TTS opens: ${JSON.stringify(h.events)}`
  );
});

test('FastLiveTranslationCoordinator flushAll finishes an open mid-utterance Simultaneous TTS turn and cancels one with no emitted text', () => {
  const finish = createCoordinatorHarness({ simultaneousEnabled: true });
  finish.coordinator.noteInputEmitted('th', 7, {
    sourceLang: 'th',
    targetLang: 'en',
  });
  finish.coordinator.pushTranslationDelta(
    'th',
    'Let us go to the market today, then',
    { sourceLang: 'th', targetLang: 'en' }
  );
  assert.ok(
    finish.events.some((event) => event.startsWith('tts-start:7:')),
    `expected simultaneous TTS start, got ${JSON.stringify(finish.events)}`
  );
  assert.equal(finish.coordinator.isIdle(), false);
  finish.events.length = 0;

  finish.coordinator.flushAll();
  assert.deepEqual(finish.events, [
    'tts-finish:7:Let us go to the market today, then',
  ]);
  assert.equal(finish.coordinator.isIdle(), true);
  finish.coordinator.reset();
  finish.events.length = 0;
  finish.coordinator.pushTranslationDelta('th', ' trailing', {
    sourceLang: 'th',
    targetLang: 'en',
  });
  assert.deepEqual(finish.events, []);

  const cancel = createCoordinatorHarness({ simultaneousEnabled: true });
  cancel.coordinator.noteInputEmitted('th', 8, {
    sourceLang: 'th',
    targetLang: 'en',
  });
  cancel.coordinator.pushTranslationDelta(
    'th',
    'Let us go to the market today, then',
    { sourceLang: 'th', targetLang: 'en' }
  );
  assert.ok(
    cancel.events.some((event) => event.startsWith('tts-start:8:')),
    `expected simultaneous TTS start, got ${JSON.stringify(cancel.events)}`
  );
  const lanes = (
    cancel.coordinator as unknown as {
      lanes: Map<
        string,
        { pendingTranslation: string; emittedPreviewForPending: string }
      >;
    }
  ).lanes;
  const lane = lanes.get('th');
  assert.ok(lane);
  lane.pendingTranslation = '';
  lane.emittedPreviewForPending = '';
  cancel.events.length = 0;

  cancel.coordinator.flushAll();
  assert.deepEqual(cancel.events, ['tts-cancel:8']);
  assert.equal(cancel.coordinator.isIdle(), true);
});
