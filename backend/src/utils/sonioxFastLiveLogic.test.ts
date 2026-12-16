import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FAST_IDLE_PENDING_STALE_MS,
  FAST_MANUAL_FINALIZE_MAX_SETTLE_MS,
  FAST_MANUAL_FINALIZE_SETTLE_MS,
  FAST_MANUAL_FINALIZE_WAIT_EMPTY_MS,
  FAST_TRANSLATION_MAX_SETTLE_MS,
  FAST_TRANSLATION_TRAILING_SETTLE_MS,
  FAST_TRANSLATION_WAIT_AFTER_END_MS,
  FastLiveTranslationCoordinator,
  SONIOX_TTS_MODEL,
  SONIOX_TTS_SAMPLE_RATE,
  buildSonioxFastStartConfig,
  buildSonioxTtsCancelMessage,
  buildSonioxTtsStreamConfig,
  buildSonioxTtsTextChunk,
  hasTargetScriptForFastRelease,
  isInvalidFastTranslationFinal,
  isInvalidFastTranslationMidStream,
  parseSonioxTtsServerMessage,
  resolveSonioxFastSpeakerGender,
  resolveSonioxTtsVoice,
  segmentSonioxFastFrameTokens,
  splitSonioxFastFrameTokens,
} from './sonioxFastLiveLogic.ts';

function createCoordinatorHarness() {
  let nowMs = 1000;
  let nextTimerId = 1;
  const timers = new Map<number, { fireAt: number; fn: () => void }>();
  const events: Array<string> = [];

  const coordinator = new FastLiveTranslationCoordinator({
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
  assert.equal(resolveSonioxTtsVoice('male'), 'Adrian');
  assert.equal(resolveSonioxTtsVoice('female'), 'Emma');
  assert.equal(resolveSonioxTtsVoice('neutral'), 'Grace');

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

  // Trailing translation word arrives 90ms after <end>
  h.advance(90);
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
  assert.equal(FAST_TRANSLATION_TRAILING_SETTLE_MS, 260);
  assert.equal(FAST_TRANSLATION_MAX_SETTLE_MS, 900);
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
