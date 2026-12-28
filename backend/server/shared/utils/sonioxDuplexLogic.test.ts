import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ECHO_DROP_MIN_SCORE,
  ECHO_RELEASE_MIN_CHARS_TH,
  LANE_IDLE_FLUSH_MS,
  LANE_IDLE_STALE_EXPIRY_MS,
  LANE_STALE_CROSS_TALK_FLUSH_MS,
  SonioxLanguageLaneRouter,
  SpokenAudioTurnSequencer,
  SpokenOutputEchoTracker,
  classifySonioxTokenLane,
  computeEchoContainment,
  detectEchoOscillation,
  isStrayThirdLanguageNoiseToken,
  shouldUseLanguageLanes,
  type EchoGuard,
  type SonioxLaneEmptyCompletionMeta,
  type SonioxLaneId,
} from './sonioxDuplexLogic.ts';
import type { CompletedSonioxTurn } from './sonioxLiveLogic.ts';

function createRouterHarness(opts?: {
  direction?: 'auto' | 'en-to-th';
  partnerLang?: 'en' | 'et';
  turnMode?: 'auto' | 'manual';
  withEchoTracker?: boolean;
  networkLeadMs?: number;
  tailMs?: number;
  splitOnSpeakerChange?: boolean;
  splitOnSpeakerChangeAllLanes?: boolean;
  gatheringMode?: boolean;
  onProvisionalTranscript?: (
    text: string,
    turnId: number,
    lane?: SonioxLaneId
  ) => void;
  onTurnActivity?: (lane: SonioxLaneId) => void;
  onInputTranscript?: (
    text: string,
    turnId: number,
    lane?: SonioxLaneId,
    speakerId?: string
  ) => void;
  onLaneIdle?: (lane: SonioxLaneId) => void;
}) {
  let nowMs = 1000;
  let nextTimerId = 1;
  const timers = new Map<number, { fireAt: number; fn: () => void }>();
  const transcripts: Array<{ turnId: number; text: string }> = [];
  const dispatched: Array<{ turnId: number; turn: CompletedSonioxTurn; lane: SonioxLaneId }> = [];
  const emptyCompleted: number[] = [];
  const emptyMeta: Array<{
    turnId: number;
    lane?: SonioxLaneId;
    meta?: SonioxLaneEmptyCompletionMeta;
  }> = [];
  const echoDropped: number[] = [];
  const now = () => nowMs;
  const tracker = opts?.withEchoTracker
    ? new SpokenOutputEchoTracker({
        now,
        networkLeadMs: opts.networkLeadMs ?? 200,
        tailMs: opts.tailMs ?? 1500,
      })
    : undefined;

  const router = new SonioxLanguageLaneRouter({
    direction: opts?.direction ?? 'auto',
    partnerLang: opts?.partnerLang ?? 'en',
    turnMode: opts?.turnMode ?? 'auto',
    ...(opts?.splitOnSpeakerChange !== undefined
      ? { splitOnSpeakerChange: opts.splitOnSpeakerChange }
      : {}),
    ...(opts?.splitOnSpeakerChangeAllLanes !== undefined
      ? { splitOnSpeakerChangeAllLanes: opts.splitOnSpeakerChangeAllLanes }
      : {}),
    ...(opts?.gatheringMode !== undefined
      ? { gatheringMode: opts.gatheringMode }
      : {}),
    echoGuard: tracker,
    now,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fireAt: nowMs + ms, fn });
      return id;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
    callbacks: {
      onInputTranscript: (text, turnId, lane, speakerId) => {
        transcripts.push({ turnId, text });
        opts?.onInputTranscript?.(text, turnId, lane, speakerId);
      },
      ...(opts?.onProvisionalTranscript
        ? { onProvisionalTranscript: opts.onProvisionalTranscript }
        : {}),
      onDispatchTurn: (turn, turnId, lane) => dispatched.push({ turnId, turn, lane }),
      onEmptyTurnComplete: (turnId, lane, meta) => {
        emptyCompleted.push(turnId);
        emptyMeta.push({ turnId, lane, meta });
      },
      onEchoDropped: (_turn, turnId) => echoDropped.push(turnId),
      ...(opts?.onTurnActivity
        ? { onTurnActivity: opts.onTurnActivity }
        : {}),
      ...(opts?.onLaneIdle ? { onLaneIdle: opts.onLaneIdle } : {}),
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

  const captionsFor = (turnId: number) =>
    transcripts
      .filter((t) => t.turnId === turnId)
      .map((t) => t.text)
      .join('');

  return {
    router,
    tracker,
    transcripts,
    dispatched,
    emptyCompleted,
    echoDropped,
    advance,
    captionsFor,
    pendingTimerCount: () => timers.size,
  };
}

test('shouldUseLanguageLanes only enables lanes for bidirectional hands-free Auto Live', () => {
  assert.equal(shouldUseLanguageLanes({ direction: 'auto', turnMode: 'auto' }), true);
  assert.equal(shouldUseLanguageLanes({ direction: 'auto', turnMode: 'manual' }), false);
  assert.equal(shouldUseLanguageLanes({ direction: 'en-to-th', turnMode: 'auto' }), false);
});

test('classifySonioxTokenLane trusts Soniox language tags, falls back to script, ignores punctuation', () => {
  assert.equal(classifySonioxTokenLane({ text: ' hello', language: 'en' }, 'en'), 'partner');
  assert.equal(classifySonioxTokenLane({ text: 'ไป', language: 'th' }, 'en'), 'th');
  // Thai speaker's Latin-script loanword stays in the Thai lane
  assert.equal(classifySonioxTokenLane({ text: ' OK', language: 'th' }, 'en'), 'th');
  assert.equal(classifySonioxTokenLane({ text: ' tere', language: 'et' }, 'et'), 'partner');
  // Mis-tagged third language falls back to script for Thai, stays exempt for ET fi/en Latin,
  // and returns null for explicit third-language Latin tokens (never coerced to partner).
  assert.equal(classifySonioxTokenLane({ text: 'กิน', language: 'lo' }, 'en'), 'th');
  assert.equal(classifySonioxTokenLane({ text: ' kiitos', language: 'fi' }, 'et'), 'partner');
  assert.equal(classifySonioxTokenLane({ text: ' xin chào', language: 'vi' }, 'en'), null);
  assert.equal(classifySonioxTokenLane({ text: ' selamat', language: 'id' }, 'en'), null);
  assert.equal(classifySonioxTokenLane({ text: ' sawat', language: 'lo' }, 'en'), null);
  assert.equal(classifySonioxTokenLane({ text: ' hello', language: 'de' }, 'et'), null);
  // Untagged Latin still falls back to partner.
  assert.equal(classifySonioxTokenLane({ text: ' hello' }, 'en'), 'partner');
  // Punctuation follows its own Soniox tag when present, otherwise stays neutral
  assert.equal(classifySonioxTokenLane({ text: '?', language: 'en' }, 'en'), 'partner');
  assert.equal(classifySonioxTokenLane({ text: '.' }, 'en'), null);
  assert.equal(classifySonioxTokenLane({ text: ' ' }, 'en'), null);
});

test('lane router splits overlapping English and Thai speech into two separate turns', () => {
  const h = createRouterHarness();
  // Both partners talk at once: Soniox interleaves their tokens in one stream
  h.router.pushMessage({
    tokens: [
      { text: 'Do', is_final: true, language: 'en' },
      { text: 'ไป', is_final: true, language: 'th' },
      { text: ' you', is_final: true, language: 'en' },
      { text: 'กิน', is_final: true, language: 'th' },
      { text: ' want', is_final: true, language: 'en' },
      { text: 'ข้าว', is_final: true, language: 'th' },
      { text: ' coffee', is_final: true, language: 'en' },
      { text: 'กัน', is_final: true, language: 'th' },
      { text: '?', is_final: true, language: 'en' },
    ],
  });
  const result = h.router.pushMessage({
    tokens: [{ text: '<end>', is_final: true }],
  });
  assert.equal(result.completedTurn, true);
  assert.equal(h.dispatched.length, 2);

  const en = h.dispatched.find((d) => d.lane === 'partner')!;
  const th = h.dispatched.find((d) => d.lane === 'th')!;
  assert.equal(en.turn.text, 'Do you want coffee?');
  assert.equal(th.turn.text, 'ไปกินข้าวกัน');
  assert.notEqual(en.turnId, th.turnId);

  // Live captions streamed per turn id, never mixed
  assert.equal(h.captionsFor(en.turnId), 'Do you want coffee?');
  assert.equal(h.captionsFor(th.turnId), 'ไปกินข้าวกัน');
});

test('lane router keeps provisional tokens per lane and clears a lane absent from a frame', () => {
  const h = createRouterHarness();
  h.router.pushMessage({
    tokens: [
      { text: 'Hello', is_final: false, language: 'en' },
      { text: 'สวัสดี', is_final: false, language: 'th' },
    ],
  });
  assert.equal(h.router.hasPendingText(), true);
  // Next frame: Thai hypothesis withdrawn, English finalized
  h.router.pushMessage({
    tokens: [{ text: 'Hello', is_final: true, language: 'en' }],
  });
  h.router.markPendingFlush();
  h.router.pushMessage({ tokens: [{ text: '<fin>', is_final: true }] });
  assert.equal(h.dispatched.length, 1);
  assert.equal(h.dispatched[0]?.turn.text, 'Hello');
  assert.equal(h.dispatched[0]?.lane, 'partner');
});

test('lane router flushes a finished speaker during cross-talk without waiting for room silence', () => {
  const h = createRouterHarness();
  h.router.pushMessage({
    tokens: [
      { text: 'ไป', is_final: true, language: 'th' },
      { text: 'กินข้าว', is_final: true, language: 'th' },
      { text: 'กัน', is_final: true, language: 'th' },
      { text: 'I', is_final: false, language: 'en' },
    ],
  });
  assert.equal(h.dispatched.length, 0);

  // English partner keeps talking; Thai lane stays quiet
  h.advance(500);
  h.router.pushMessage({
    tokens: [{ text: 'I was thinking', is_final: false, language: 'en' }],
  });
  assert.equal(h.dispatched.length, 0);

  h.advance(LANE_IDLE_FLUSH_MS);
  h.router.pushMessage({
    tokens: [{ text: 'I was thinking that we', is_final: false, language: 'en' }],
  });
  assert.equal(h.dispatched.length, 1);
  assert.equal(h.dispatched[0]?.lane, 'th');
  assert.equal(h.dispatched[0]?.turn.text, 'ไปกินข้าวกัน');

  // English finishes later under its own turn id
  h.router.pushMessage({
    tokens: [
      { text: 'I was thinking that we should go.', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h.dispatched.length, 2);
  assert.equal(h.dispatched[1]?.lane, 'partner');
  assert.equal(h.dispatched[1]?.turn.text, 'I was thinking that we should go.');
  assert.notEqual(h.dispatched[0]?.turnId, h.dispatched[1]?.turnId);
});

test('lane router does not idle-flush a lone speaker who just pauses (waits for Soniox endpoint)', () => {
  const h = createRouterHarness();
  h.router.pushMessage({
    tokens: [{ text: 'ไปกินข้าว', is_final: true, language: 'th' }],
  });
  h.advance(LANE_IDLE_FLUSH_MS + 500);
  h.router.pushMessage({ tokens: [{ text: 'กัน', is_final: false, language: 'th' }] });
  assert.equal(h.dispatched.length, 0);
});

test('single-lane mode (manual / one-way) keeps one assembler and emits empty completion on silent finalize', () => {
  const h = createRouterHarness({ turnMode: 'manual' });
  assert.equal(h.router.laneMode, false);
  h.router.pushMessage({
    tokens: [
      { text: 'Hello', is_final: true, language: 'en' },
      { text: 'สวัสดี', is_final: true, language: 'th' },
    ],
  });
  h.router.markPendingFlush();
  h.router.pushMessage({ tokens: [{ text: '<fin>', is_final: true }] });
  assert.equal(h.dispatched.length, 1);
  assert.equal(h.dispatched[0]?.lane, 'all');

  h.router.markPendingFlush();
  const res = h.router.pushMessage({ tokens: [{ text: '<fin>', is_final: true }] });
  assert.equal(res.completedTurn, false);
  assert.equal(res.receivedFinalizeAck, true);
  h.router.handleMissingTurn(true);
  assert.equal(h.emptyCompleted.length, 1);
});

test('computeEchoContainment scores leaked playback high and new speech low', () => {
  assert.ok(computeEchoContainment('ไปกินข้าวกันไหม', 'ไปกินข้าวกันมั้ยจ๊ะ') >= 0.9);
  assert.ok(computeEchoContainment('do you want to eat', 'Do you want to eat together?') >= 0.9);
  assert.ok(computeEchoContainment('พรุ่งนี้ทำงานไหม', 'ไปกินข้าวกันมั้ย') < 0.3);
  assert.equal(computeEchoContainment('', 'anything'), 0);
});

test('echo tracker + lane router drop leaked Thai playback while the mic stays open', () => {
  const h = createRouterHarness({ withEchoTracker: true });
  const tracker = h.tracker!;
  // Bridge is playing a Thai translation (turn 90) out loud
  tracker.noteOutputText(90, 'th', 'ไปกินข้าวกันมั้ยจ๊ะ');
  tracker.noteAudioEmitted(90, 'th', 2000);

  h.advance(600);
  h.router.pushMessage({
    tokens: [{ text: 'ไปกินข้าว', is_final: true, language: 'th' }],
  });
  // Captions held: nothing shown yet
  assert.equal(h.transcripts.length, 0);
  h.router.pushMessage({
    tokens: [
      { text: 'กันมั้ย', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h.dispatched.length, 0);
  assert.equal(h.echoDropped.length, 1);
  assert.equal(h.transcripts.length, 0);
});

test('echo tracker releases held captions as soon as same-language speech clearly differs from playback', () => {
  const h = createRouterHarness({ withEchoTracker: true });
  const tracker = h.tracker!;
  tracker.noteOutputText(90, 'th', 'ไปกินข้าวกันมั้ยจ๊ะ');
  tracker.noteAudioEmitted(90, 'th', 2000);

  h.advance(400);
  // Thai partner starts replying during playback
  h.router.pushMessage({
    tokens: [{ text: 'ไม่', is_final: true, language: 'th' }],
  });
  assert.equal(h.transcripts.length, 0);
  h.router.pushMessage({
    tokens: [{ text: 'อยากไปเพราะพรุ่งนี้ต้องทำงาน', is_final: true, language: 'th' }],
  });
  assert.ok(h.transcripts.length > 0);
  h.router.pushMessage({ tokens: [{ text: '<end>', is_final: true }] });
  assert.equal(h.dispatched.length, 1);
  assert.equal(h.dispatched[0]?.turn.text, 'ไม่อยากไปเพราะพรุ่งนี้ต้องทำงาน');
  assert.equal(h.captionsFor(h.dispatched[0]?.turnId ?? -1), 'ไม่อยากไปเพราะพรุ่งนี้ต้องทำงาน');
});

test('echo tracker releases held Thai captions at 6 chars once clearly diverging from playback', () => {
  assert.equal(ECHO_RELEASE_MIN_CHARS_TH, 6);
  const h = createRouterHarness({ withEchoTracker: true });
  const tracker = h.tracker!;
  tracker.noteOutputText(90, 'th', 'ไปกินข้าวกันมั้ยจ๊ะ');
  tracker.noteAudioEmitted(90, 'th', 2000);

  h.advance(400);
  // 6-char Thai reply ("ไม่หิวแล้ว" = 9 compact chars, starts diverging immediately)
  h.router.pushMessage({
    tokens: [{ text: 'ไม่หิว', is_final: true, language: 'th' }],
  });
  // 6 Thai chars diverging from playback -> released promptly during echo-risk window
  assert.ok(h.transcripts.length > 0);
  assert.equal(h.captionsFor(1), 'ไม่หิว');
  // ...whereas a 5-char Thai echo-risk fragment stays held until more evidence arrives
  const hShort = createRouterHarness({ withEchoTracker: true });
  hShort.tracker!.noteOutputText(90, 'th', 'ไปกินข้าวกันมั้ยจ๊ะ');
  hShort.tracker!.noteAudioEmitted(90, 'th', 2000);
  hShort.advance(400);
  hShort.router.pushMessage({
    tokens: [{ text: 'ไม่มา', is_final: true, language: 'th' }],
  });
  assert.equal(hShort.transcripts.length, 0);
});

test('short everyday Thai quick replies right after playback end survive echo drops', () => {
  for (const phrase of [
    'หิว',
    'ร้อน',
    'เอา',
    'ครับ',
    'ค่ะ',
    'เปล่า',
    'ไม่รู้',
    'อะไร',
    'ดีมาก',
    'สวัสดีครับ',
    'สวัสดีค่ะ',
    'ได้ครับ',
    'ได้ค่ะ',
    'ไม่เป็นไรครับ',
    'ไม่เป็นไรค่ะ',
    'ขอบคุณครับ',
    'ขอบคุณค่ะ',
    'ขอบคุณนะครับ',
    'ขอบคุณนะคะ',
    'โอเคเลย',
    'เดี๋ยวนะ',
    'ป่ะ',
    'ได้ไหม',
    'ถูกต้อง',
  ]) {
    const h = createRouterHarness({ withEchoTracker: true });
    const tracker = h.tracker!;
    tracker.noteOutputText(96, 'th', 'คืนนี้อยากกินอะไรไหมครับ');
    tracker.noteAudioEmitted(96, 'th', 1200);
    h.advance(1200);
    tracker.noteClientPlaybackEnded({ turnId: 96, hardwareTailMs: 150 });
    h.advance(250);
    h.router.pushMessage({
      tokens: [
        { text: phrase, is_final: true, language: 'th' },
        { text: '<end>', is_final: true },
      ],
    });
    assert.equal(h.echoDropped.length, 0, `Expected Thai quick reply "${phrase}" not to be echo-dropped`);
    assert.equal(h.dispatched.length, 1, `Expected Thai quick reply "${phrase}" to dispatch`);
    assert.equal(h.dispatched[0]?.turn.text, phrase);
  }
});

test('echo tracker never holds the other language lane (English speaker during Thai playback)', () => {
  const h = createRouterHarness({ withEchoTracker: true });
  h.tracker!.noteOutputText(90, 'th', 'ไปกินข้าวกันมั้ยจ๊ะ');
  h.tracker!.noteAudioEmitted(90, 'th', 2000);
  h.advance(300);
  h.router.pushMessage({ tokens: [{ text: 'Sure', is_final: true, language: 'en' }] });
  assert.equal(h.transcripts.length, 1);
  assert.equal(h.transcripts[0]?.text, 'Sure');
});

test('echo tracker risk window ends after playback plus tail', () => {
  let now = 0;
  const tracker = new SpokenOutputEchoTracker({
    now: () => now,
    networkLeadMs: 200,
    tailMs: 1500,
  });
  tracker.noteOutputText(1, 'partner', 'Do you want to eat?');
  tracker.noteAudioEmitted(1, 'partner', 1000);
  assert.equal(tracker.isEchoRisk('partner', 100), true);
  assert.equal(tracker.isEchoRisk('th', 100), false);
  assert.equal(tracker.isEchoRisk('all', 100), true);
  assert.equal(tracker.isEchoRisk('partner', 200 + 1000 + 1400), true);
  assert.equal(tracker.isEchoRisk('partner', 200 + 1000 + 1600), false);
  now = 500;
  assert.ok(tracker.echoScore('partner', 'do you want to eat', 0) >= ECHO_DROP_MIN_SCORE);
});

test('SpokenAudioTurnSequencer plays parallel translations one after another', () => {
  const events: string[] = [];
  const seq = new SpokenAudioTurnSequencer({
    emitAudio: (turnId, chunk) => events.push(`a${turnId}:${chunk}`),
    emitComplete: (turnId, empty) => events.push(`c${turnId}${empty ? ':empty' : ''}`),
  });

  seq.pushAudio(1, 'x');
  seq.pushAudio(2, 'p');
  seq.pushAudio(1, 'y');
  seq.pushAudio(2, 'q');
  // Turn 2 finishes generating first, but must wait for turn 1 to finish speaking
  seq.complete(2, false);
  // A text-only / empty turn passes straight through
  seq.complete(3, true);
  assert.deepEqual(events, ['a1:x', 'a1:y', 'c3:empty']);

  seq.complete(1, false);
  assert.deepEqual(events, ['a1:x', 'a1:y', 'c3:empty', 'c1', 'a2:p', 'a2:q', 'c2']);

  // Speaker is free again: next turn streams immediately
  seq.pushAudio(4, 'z');
  assert.equal(events.at(-1), 'a4:z');
  assert.equal(seq.speakingTurnId, 4);
});

test('SpokenAudioTurnSequencer bounds queued turns and suppresses stale queued audio', () => {
  const events: string[] = [];
  const seq = new SpokenAudioTurnSequencer({
    emitAudio: (turnId, chunk) => events.push(`a${turnId}:${chunk}`),
    emitComplete: (turnId, empty) => events.push(`c${turnId}${empty ? ':empty' : ''}`),
  });
  seq.pushAudio(1, 'one');
  for (let id = 2; id <= 8; id++) {
    seq.pushAudio(id, `chunk-${id}`);
  }
  seq.complete(1, false);
  // Oldest queued turns were evicted; turn 3 becomes current immediately.
  assert.deepEqual(events, ['a1:one', 'c1', 'a3:chunk-3']);
  // Suppressed turn 2 still settles its caption when its upstream completes.
  seq.complete(2, false);
  assert.equal(events.includes('c2:empty'), false);
  assert.ok(events.includes('c2'));
  assert.equal(events.some((e) => e.startsWith('a2:')), false);
  // Any late audio for a suppressed turn is ignored.
  seq.pushAudio(2, 'late');
  assert.equal(events.some((e) => e === 'a2:late'), false);
});

test('SpokenAudioTurnSequencer hands the speaker to a queued turn that is still generating', () => {
  const events: string[] = [];
  const seq = new SpokenAudioTurnSequencer({
    emitAudio: (turnId, chunk) => events.push(`a${turnId}:${chunk}`),
    emitComplete: (turnId) => events.push(`c${turnId}`),
  });
  seq.pushAudio(1, 'x');
  seq.pushAudio(2, 'p');
  seq.complete(1, false);
  seq.pushAudio(2, 'q');
  seq.complete(2, false);
  assert.deepEqual(events, ['a1:x', 'c1', 'a2:p', 'a2:q', 'c2']);
});

test('SpokenAudioTurnSequencer.cancelAll flushes active and queued audio and settles already-completed queued turns', () => {
  const events: string[] = [];
  const seq = new SpokenAudioTurnSequencer({
    emitAudio: (turnId, chunk) => events.push(`a${turnId}:${chunk}`),
    emitComplete: (turnId, empty) => events.push(`c${turnId}${empty ? ':empty' : ''}`),
  });

  seq.pushAudio(1, 'a');
  seq.pushAudio(2, 'b');
  seq.complete(2, false); // Turn 2 finished generating while waiting behind Turn 1
  seq.pushAudio(3, 'c'); // Turn 3 is still generating while queued

  const cancelled = seq.cancelAll();
  assert.deepEqual(cancelled, [1, 2, 3]);
  assert.equal(seq.speakingTurnId, null);
  assert.equal(seq.hasQueuedAudio(), false);
  // Turn 2 settled cleanly so its text commits without playing buffered 'b'
  assert.deepEqual(events, ['a1:a', 'c2']);

  // Turn 1 and Turn 3 finish generating later -> emitComplete cleanly without replaying audio
  seq.complete(1, false);
  seq.complete(3, false);
  assert.deepEqual(events, ['a1:a', 'c2', 'c1', 'c3']);
});

test('SpokenAudioTurnSequencer.cancelTurn cancels only the targeted current or queued turn and advances cleanly', () => {
  const events: string[] = [];
  const seq = new SpokenAudioTurnSequencer({
    emitAudio: (turnId, chunk) => events.push(`a${turnId}:${chunk}`),
    emitComplete: (turnId, empty) =>
      events.push(`c${turnId}${empty ? ':empty' : ''}`),
  });

  seq.pushAudio(1, 'a');
  seq.pushAudio(2, 'b');
  seq.pushAudio(3, 'c');
  seq.pushAudio(3, 'd');
  assert.equal(seq.speakingTurnId, 1);

  // Queued cancel removes only Turn 2; current Turn 1 and Turn 3/other queued data stay intact
  assert.equal(seq.cancelTurn(2), true);
  assert.equal(seq.speakingTurnId, 1);
  assert.equal(seq.hasQueuedAudio(), true);
  assert.equal(seq.cancelTurn(99), false);

  // Cancelling current Turn 1 advances immediately to queued Turn 3 without losing chunks
  assert.equal(seq.cancelTurn(1), true);
  assert.equal(seq.speakingTurnId, 3);
  seq.complete(3, false);
  assert.deepEqual(events, ['a1:a', 'a3:c', 'a3:d', 'c3']);

  // Queued entry left behind after current cancellation still plays; complete(2) afterwards is clean
  seq.complete(2, false);
  assert.deepEqual(events, ['a1:a', 'a3:c', 'a3:d', 'c3', 'c2']);
});

test('echo tracker rescues short real reply after confirmed playback end (e.g. "เอากาแฟ" after "เอากาแฟไหม") while still dropping echoes and AEC suffix leaks', () => {
  const h = createRouterHarness({ withEchoTracker: true });
  const tracker = h.tracker!;
  // Phone speaks Thai question "เอากาแฟไหม" (turn 40, starts t=1000, ends t=2000 + 180ms hw tail = 2180)
  tracker.noteOutputText(40, 'th', 'เอากาแฟไหม');
  tracker.noteAudioEmitted(40, 'th', 1000);
  tracker.noteClientPlaybackStarted({ turnId: 40, remainingMs: 1000, hardwareTailMs: 180 });

  h.advance(1000); // t=2000: client Web Audio finishes, hardware tail ends at t=2180
  tracker.noteClientPlaybackEnded({ turnId: 40, hardwareTailMs: 180 });

  // Case 1: Human replies quickly at t=2350 (170ms after speaker went silent) with "เอากาแฟ"
  h.advance(350); // t=2350
  h.router.pushMessage({
    tokens: [{ text: 'เอา', is_final: false, language: 'th' }],
  });
  h.advance(150);
  h.router.pushMessage({
    tokens: [
      { text: 'เอากาแฟ', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h.echoDropped.length, 0);
  assert.equal(h.dispatched.length, 1);
  assert.equal(h.dispatched[0]?.turn.text, 'เอากาแฟ');

  // Case 2: AEC tail leak of the question suffix "กาแฟไหม" arriving right after playback end -> STILL dropped!
  const hLeak = createRouterHarness({ withEchoTracker: true });
  hLeak.tracker!.noteOutputText(41, 'th', 'เอากาแฟไหม');
  hLeak.tracker!.noteAudioEmitted(41, 'th', 1000);
  hLeak.advance(1000);
  hLeak.tracker!.noteClientPlaybackEnded({ turnId: 41, hardwareTailMs: 180 });
  hLeak.advance(300); // t=2300 (inside 550ms confirmed tail)
  hLeak.router.pushMessage({
    tokens: [{ text: 'กาแฟ', is_final: false, language: 'th' }],
  });
  hLeak.router.pushMessage({
    tokens: [
      { text: 'กาแฟไหม', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hLeak.dispatched.length, 0);
  assert.equal(hLeak.echoDropped.length, 1);

  // Case 3: Confirmed playback end + provisional onset >550ms later isn't even held (fast English reply "Coffee")
  const hEn = createRouterHarness({ withEchoTracker: true });
  hEn.tracker!.noteOutputText(42, 'partner', 'Do you want coffee?');
  hEn.tracker!.noteAudioEmitted(42, 'partner', 1000);
  hEn.advance(1000);
  hEn.tracker!.noteClientPlaybackEnded({ turnId: 42, hardwareTailMs: 150 }); // actual end t=2150
  hEn.advance(750); // t=2750 (> 2150 + 550)
  hEn.router.pushMessage({
    tokens: [{ text: 'Coffee', is_final: false, language: 'en' }],
  });
  hEn.router.pushMessage({
    tokens: [
      { text: 'Coffee', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hEn.echoDropped.length, 0);
  assert.equal(hEn.dispatched.length, 1);
  assert.equal(hEn.dispatched[0]?.turn.text, 'Coffee');
});

test('echo tracker accounts for Bluetooth hardware latency and collapses window immediately on Reply Now cancel', () => {
  let now = 1000;
  const tracker = new SpokenOutputEchoTracker({ now: () => now, networkLeadMs: 200, tailMs: 1800 });
  tracker.noteOutputText(10, 'th', 'ไปกินข้าวกันไหม');
  tracker.noteAudioEmitted(10, 'th', 1000); // initial estimate end = 2200

  // Bluetooth speaker reports 450ms output latency and 1100ms remaining -> extends end to 1000 + 1100 + 450 = 2550
  tracker.noteClientPlaybackStarted({ turnId: 10, remainingMs: 1100, hardwareTailMs: 450 });
  now = 2400;
  assert.equal(tracker.isEchoRisk('th', now, true), true);

  // User taps Reply Now at t=5600 on a fresh turn -> echo window collapses to short 350ms decay
  now = 5000;
  tracker.noteOutputText(11, 'th', 'เดี๋ยวไปเจอกันที่ร้านนะ');
  tracker.noteAudioEmitted(11, 'th', 4000); // would have lasted until t=9450 + 1800ms
  now = 5600;
  tracker.notePlaybackCancelled();
  assert.equal(tracker.isEchoRisk('th', 5800, true), true); // inside 350ms click decay
  assert.equal(tracker.isEchoRisk('th', 6050, true), false); // cleared well before unplayed 4s audio
});

test('echo tracker noteClientPlaybackEnded tracks actual audio emit order and never prematurely ends out-of-order lower turnId', () => {
  let now = 1000;
  const tracker = new SpokenOutputEchoTracker({
    now: () => now,
    networkLeadMs: 200,
    tailMs: 1800,
  });

  // Out-of-order parallel translation: Turn 2 (short) emits audio FIRST, Turn 1 (long) emits SECOND
  tracker.noteOutputText(2, 'partner', 'Yes!');
  tracker.noteAudioEmitted(2, 'partner', 400); // emitOrder 1, ends ~1600

  now = 1400;
  tracker.noteOutputText(1, 'th', 'เดี๋ยววันนี้เราไปกินข้าวร้านเดิมกันไหม');
  tracker.noteAudioEmitted(1, 'th', 3500); // emitOrder 2, ends ~5100

  // Client finishes playing Turn 2 at t=1450 -> must confirm Turn 2 ONLY and keep Turn 1 protected!
  now = 1450;
  tracker.noteClientPlaybackEnded({ turnId: 2, hardwareTailMs: 180 });

  // At t=3500 (well past Turn 2's confirmed end + 550ms, while Turn 1 is still playing):
  now = 3500;
  assert.equal(tracker.isEchoRisk('partner', now, true), false);
  assert.equal(tracker.isEchoRisk('th', now, true), true);
  assert.equal(
    tracker.shouldDropAsEcho('th', 'เดี๋ยววันนี้เราไปกินข้าวร้านเดิมกันไหม', 2000, true),
    true
  );
});

test('lane router blocks early caption release while outputTranscription is unpopulated and still drops echo at dispatch even after early release', () => {
  // Case A: Audio emitted before outputTranscription arrives -> must NOT release held captions early
  const hLag = createRouterHarness({ withEchoTracker: true });
  hLag.tracker!.noteAudioEmitted(50, 'th', 2500); // audio playing, text still empty!
  hLag.advance(300);
  hLag.router.pushMessage({
    tokens: [{ text: 'เดี๋ยวไปกินข้าวกัน', is_final: true, language: 'th' }],
  });
  // Still held because audio entry has no output text yet
  assert.equal(hLag.transcripts.length, 0);

  // Now Gemini's outputTranscription catches up before <end>
  hLag.tracker!.noteOutputText(50, 'th', 'เดี๋ยวไปกินข้าวกันนะ');
  hLag.router.pushMessage({
    tokens: [
      { text: 'นะ', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hLag.dispatched.length, 0);
  assert.equal(hLag.echoDropped.length, 1);
  assert.equal(hLag.emptyCompleted.length, 0); // never shown to client

  // Case B: First 10 chars diverge so caption releases early, but full utterance is mostly echo ->
  // dispatch still drops it AND emits empty turnComplete to clear client preview
  const hPostRelease = createRouterHarness({ withEchoTracker: true });
  hPostRelease.tracker!.noteOutputText(
    51,
    'partner',
    'Let us grab coffee at the cafe down the street tonight.'
  );
  hPostRelease.tracker!.noteAudioEmitted(51, 'partner', 3000);
  hPostRelease.advance(300);
  hPostRelease.router.pushMessage({
    tokens: [{ text: 'Wait actually ', is_final: true, language: 'en' }],
  });
  // Released early because "Wait actually" (12 chars) had 0 overlap with reference
  assert.equal(hPostRelease.transcripts.length, 1);

  hPostRelease.router.pushMessage({
    tokens: [
      {
        text: 'let us grab coffee at the cafe down the street tonight.',
        is_final: true,
        language: 'en',
      },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hPostRelease.dispatched.length, 0);
  assert.equal(hPostRelease.echoDropped.length, 1);
  assert.deepEqual(hPostRelease.emptyCompleted, [1]);
});

test('lane router drops connector-ending echo fragments immediately without coalescing a fast human reply onto them', () => {
  const h = createRouterHarness({ withEchoTracker: true });
  h.tracker!.noteOutputText(60, 'th', 'ไปกินข้าวกันเพราะว่าฝนไม่ตก');
  h.tracker!.noteAudioEmitted(60, 'th', 2000);

  h.advance(400);
  // Leaked echo ends on a dangling connector ("เพราะว่า") that normally triggers an 800ms coalesce hold
  h.router.pushMessage({
    tokens: [
      { text: 'ไปกินข้าวกันเพราะว่า', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h.router.hasPendingHold(), false);
  assert.equal(h.echoDropped.length, 1);
  assert.equal(h.dispatched.length, 0);

  // Human replies 300ms later -> gets a clean turn of its own, NOT merged with echo
  h.advance(300);
  h.router.pushMessage({
    tokens: [
      { text: 'ไม่หิวเลย กินมาแล้ว', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h.dispatched.length, 1);
  assert.equal(h.dispatched[0]?.turn.text, 'ไม่หิวเลย กินมาแล้ว');
});

test('lane router drops cross-lane mixed-script loanword echo while keeping normal opposite-language replies intact', () => {
  const h = createRouterHarness({ withEchoTracker: true });
  h.tracker!.noteOutputText(70, 'th', 'ไป Starbucks กันมั้ย');
  h.tracker!.noteAudioEmitted(70, 'th', 2000);

  h.advance(300);
  // Soniox tags leaked "Starbucks" from Thai speaker output as 'en' -> routed to 'partner' lane
  h.router.pushMessage({
    tokens: [
      { text: 'Starbucks', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h.dispatched.length, 0);
  assert.equal(h.echoDropped.length, 1);
  assert.equal(h.emptyCompleted.length, 1); // clears preview streamed to partner lane

  // Real English reply during the same Thai playback still dispatches cleanly
  h.advance(200);
  h.router.pushMessage({
    tokens: [
      { text: 'Sounds great!', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h.dispatched.length, 1);
  assert.equal(h.dispatched[0]?.lane, 'partner');
  assert.equal(h.dispatched[0]?.turn.text, 'Sounds great!');
});

test('lane router keeps isolated within-frame English loanword inside Thai sentence without breaking real cross-talk', () => {
  const h = createRouterHarness();
  h.router.pushMessage({
    tokens: [
      { text: 'ไป', is_final: true, language: 'th' },
      { text: ' Starbucks', is_final: true, language: 'en' },
      { text: ' กันมั้ย', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h.dispatched.length, 1);
  assert.equal(h.dispatched[0]?.lane, 'th');
  assert.equal(h.dispatched[0]?.turn.text, 'ไป Starbucks กันมั้ย');

  // OK / Okay are everyday Thai loanwords and must bridge inside a Thai sentence too.
  const hOk = createRouterHarness();
  hOk.router.pushMessage({
    tokens: [
      { text: 'ได้', is_final: true, language: 'th' },
      { text: ' OK', is_final: true, language: 'en' },
      { text: ' ไหม', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hOk.dispatched.length, 1);
  assert.equal(hOk.dispatched[0]?.lane, 'th');
  assert.equal(hOk.dispatched[0]?.turn.text, 'ได้ OK ไหม');

  // Standalone English quick reply ("Wait") between Thai tokens is NOT swallowed into Thai
  const hInterject = createRouterHarness();
  hInterject.router.pushMessage({
    tokens: [
      { text: 'ไป', is_final: true, language: 'th' },
      { text: ' Wait', is_final: true, language: 'en' },
      { text: ' กันมั้ย', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hInterject.dispatched.length, 2);

  // 2-word loanword run ("Central World") and lowercase noun ("pizza") inside Thai stay intact
  const hTwoWord = createRouterHarness();
  hTwoWord.router.pushMessage({
    tokens: [
      { text: 'ไป', is_final: true, language: 'th' },
      { text: ' Central', is_final: true, language: 'en' },
      { text: ' World', is_final: true, language: 'en' },
      { text: ' กัน', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hTwoWord.dispatched.length, 1);
  assert.equal(hTwoWord.dispatched[0]?.lane, 'th');
  assert.equal(hTwoWord.dispatched[0]?.turn.text, 'ไป Central World กัน');
});

test('lane router drops echo that starts mid-turn AFTER a partner already began speaking', () => {
  const h = createRouterHarness({ withEchoTracker: true });

  // Partner starts speaking before any audio plays (not held at turn start)
  h.router.pushMessage({
    tokens: [{ text: 'อืม', is_final: true, language: 'th' }],
  });
  assert.equal(h.transcripts.length, 1);

  // Playback starts mid-turn and leaks into the same open Thai turn
  h.advance(200);
  h.tracker!.noteOutputText(80, 'th', 'ไปกินข้าวกันมั้ยจ๊ะ');
  h.tracker!.noteAudioEmitted(80, 'th', 2000);

  h.advance(400);
  h.router.pushMessage({
    tokens: [
      { text: 'ไปกินข้าวกันมั้ย', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h.dispatched.length, 0);
  assert.equal(h.echoDropped.length, 1);
  assert.deepEqual(h.emptyCompleted, [1]);
});

test('short real listener replies ("no", "ok", "Sure", "อร่อยมาก") are not falsely dropped as echo', () => {
  // Whole-word containment prevents substring false positives ("no" in "know", "ok" in "okay")
  assert.equal(computeEchoContainment('no', 'I know you are tired'), 0);
  assert.equal(computeEchoContainment('ok', "It's okay, don't worry"), 0);
  assert.equal(computeEchoContainment('yes', 'Yesterday was nice'), 0);

  // "no" during "I know you are tired" is NEVER dropped
  const hNo = createRouterHarness({ withEchoTracker: true });
  hNo.tracker!.noteOutputText(91, 'partner', 'I know you are tired');
  hNo.tracker!.noteAudioEmitted(91, 'partner', 1800);
  hNo.advance(300);
  hNo.router.pushMessage({
    tokens: [
      { text: 'No', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hNo.echoDropped.length, 0);
  assert.equal(hNo.dispatched.length, 1);
  assert.equal(hNo.dispatched[0]?.turn.text, 'No');

  // "Sure" right after "Are you sure?" finishes playback is protected as a real reply
  const hSure = createRouterHarness({ withEchoTracker: true });
  hSure.tracker!.noteOutputText(92, 'partner', 'Are you sure?');
  hSure.tracker!.noteAudioEmitted(92, 'partner', 900);
  hSure.advance(900);
  hSure.tracker!.noteClientPlaybackEnded({ turnId: 92, hardwareTailMs: 150 }); // ends at 2050
  hSure.advance(250); // t=2150 (>= 2050)
  hSure.router.pushMessage({
    tokens: [
      { text: 'Sure', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hSure.echoDropped.length, 0);
  assert.equal(hSure.dispatched.length, 1);
  assert.equal(hSure.dispatched[0]?.turn.text, 'Sure');

  // "อร่อยมาก" inside longer Thai sentence "อาหารนี้อร่อยมากเลยนะ" is not falsely dropped
  const hThai = createRouterHarness({ withEchoTracker: true });
  hThai.tracker!.noteOutputText(93, 'th', 'อาหารนี้อร่อยมากเลยนะ');
  hThai.tracker!.noteAudioEmitted(93, 'th', 1800);
  hThai.advance(500);
  hThai.router.pushMessage({
    tokens: [
      { text: 'อร่อยมาก', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hThai.echoDropped.length, 0);
  assert.equal(hThai.dispatched.length, 1);
  assert.equal(hThai.dispatched[0]?.turn.text, 'อร่อยมาก');

  // Opening-word AEC leak ("Yes" from "Yes, let's go eat dinner together" or "ไม่" from
  // "ไม่เป็นไรเลยนะ เดี๋ยวเราไปกินข้าวกัน") during active playback IS dropped as echo
  const hPrefixEn = createRouterHarness({ withEchoTracker: true });
  hPrefixEn.tracker!.noteOutputText(94, 'partner', "Yes, let's go eat dinner together");
  hPrefixEn.tracker!.noteAudioEmitted(94, 'partner', 2000);
  hPrefixEn.advance(250);
  hPrefixEn.router.pushMessage({
    tokens: [
      { text: 'Yes', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hPrefixEn.dispatched.length, 0);
  assert.equal(hPrefixEn.echoDropped.length, 1);

  const hPrefixTh = createRouterHarness({ withEchoTracker: true });
  hPrefixTh.tracker!.noteOutputText(95, 'th', 'ไม่เป็นไรเลยนะ เดี๋ยวเราไปกินข้าวกัน');
  hPrefixTh.tracker!.noteAudioEmitted(95, 'th', 2200);
  hPrefixTh.advance(250);
  hPrefixTh.router.pushMessage({
    tokens: [
      { text: 'ไม่', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hPrefixTh.dispatched.length, 0);
  assert.equal(hPrefixTh.echoDropped.length, 1);
});

test('classifySonioxTokenLane keeps pure Thai Unicode in th lane even when streaming LID lags, and splitTokens bridges cross-frame loanwords and leading digits', () => {
  // Pure Thai Unicode overrides lagging language:'en' tag
  assert.equal(
    classifySonioxTokenLane({ text: 'พร้อม', is_final: true, language: 'en' }, 'en'),
    'th'
  );
  // Thai speaker saying Latin "OK" still follows language:'th' tag
  assert.equal(
    classifySonioxTokenLane({ text: 'OK', is_final: true, language: 'th' }, 'en'),
    'th'
  );

  // Cross-frame loanword bridging: Frame 2 provisional " Starbucks" must NOT poison Frame 3 bridging
  const hBridge = createRouterHarness();
  hBridge.router.pushMessage({
    tokens: [{ text: 'ไป', is_final: true, language: 'th' }],
  });
  hBridge.advance(200);
  hBridge.router.pushMessage({
    tokens: [{ text: ' Starbucks', is_final: false, language: 'en' }],
  });
  hBridge.advance(200);
  hBridge.router.pushMessage({
    tokens: [
      { text: ' Starbucks', is_final: true, language: 'en' },
      { text: ' กัน', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hBridge.dispatched.length, 1);
  assert.equal(hBridge.dispatched[0]?.lane, 'th');
  assert.equal(hBridge.dispatched[0]?.turn.text, 'ไป Starbucks กัน');

  // Leading untagged digits look ahead to "บาท" instead of inheriting previous English speaker's lane
  const hDigits = createRouterHarness();
  hDigits.router.pushMessage({
    tokens: [
      { text: 'How much is it?', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  hDigits.advance(300);
  hDigits.router.pushMessage({
    tokens: [
      { text: '500', is_final: true },
      { text: ' ', is_final: true },
      { text: 'บาท', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hDigits.dispatched.length, 2);
  assert.equal(hDigits.dispatched[1]?.lane, 'th');
  assert.equal(hDigits.dispatched[1]?.turn.text, '500 บาท');
});

test('echo containment handles curly apostrophes and unspaced Thai+Latin loanwords without false-dropping 2-char Thai replies', () => {
  // Curly apostrophe contraction echoes still match
  assert.equal(computeEchoContainment("Don't", 'Don’t worry about it'), 1);
  // Unspaced Thai + Latin loanword matches cross-lane echo
  assert.equal(computeEchoContainment('Grab', 'เรียกGrabนะ'), 1);
  // 2-char Thai real replies are NOT dropped as arbitrary inner substrings
  assert.equal(computeEchoContainment('มา', 'ขอบคุณมากเลยนะ'), 0);
  assert.equal(computeEchoContainment('ดี', 'สวัสดีค่ะ'), 0);
  // Trailing Thai particle echo IS still caught
  assert.equal(computeEchoContainment('นะ', 'คืนนี้ไปกินข้าวกันนะ'), 1);
});

test('SpokenOutputEchoTracker queues Turn 2 onset accurately, reflows on late Turn 1 end, and isolates question-reply protection', () => {
  let now = 1000;
  const tracker = new SpokenOutputEchoTracker({
    now: () => now,
    networkLeadMs: 200,
    tailMs: 1800,
  });

  // Turn 1 (Thai, 4s) starts at t=1000 (ends ~5200); Turn 2 (English, 2s) queued at t=1500
  tracker.noteOutputText(1, 'th', 'เดี๋ยวไปเจอกันที่ร้านนะ');
  tracker.noteAudioEmitted(1, 'th', 4000);
  now = 1500;
  tracker.noteOutputText(2, 'partner', 'See you there');
  tracker.noteAudioEmitted(2, 'partner', 2000);

  // At t=2000, Turn 2 hasn't started playing yet -> must NOT mark partner lane in echo risk
  now = 2000;
  assert.equal(tracker.isEchoRisk('partner', now, true), false);

  // Turn 1 finishes LATE at t=6500 (actualEndAt=6700) -> Turn 2 reflows forward past 8700
  now = 6500;
  tracker.noteClientPlaybackEnded({ turnId: 1, hardwareTailMs: 200 });
  now = 7500;
  assert.equal(tracker.isEchoRisk('partner', now, true), true);

  // Question-reply protection ignores an earlier unrelated statement in the overlap window
  now = 20_000;
  tracker.noteOutputText(10, 'th', 'เดี๋ยวลงไปข้างล่างนะ');
  tracker.noteAudioEmitted(10, 'th', 500);
  now = 20_600;
  tracker.noteClientPlaybackEnded({ turnId: 10, hardwareTailMs: 100 }); // ends 20_700

  now = 20_800;
  tracker.noteOutputText(11, 'th', 'เอากาแฟไหม');
  tracker.noteAudioEmitted(11, 'th', 500);
  now = 21_400;
  tracker.noteClientPlaybackEnded({ turnId: 11, hardwareTailMs: 100 }); // ends 21_500

  now = 21_600;
  assert.equal(tracker.shouldDropAsEcho('th', 'เอากาแฟ', 21_600, false), false);
});

test('lane router does not prematurely slice a pausing speaker when the other lane only has playback echo', () => {
  const h = createRouterHarness({ withEchoTracker: true });
  const tracker = h.tracker!;
  // Thai translation is actively playing out of the speaker
  tracker.noteOutputText(50, 'th', 'เดี๋ยวพรุ่งนี้เราไปกินข้าวกันนะ');
  tracker.noteAudioEmitted(50, 'th', 3000);
  h.advance(300);

  // English speaker starts a sentence and pauses briefly
  h.router.pushMessage({
    tokens: [{ text: 'I was thinking maybe', is_final: true, language: 'en' }],
  });
  // Speaker echo leaks provisional Thai tokens into the 'th' lane during playback
  h.advance(LANE_IDLE_FLUSH_MS + 100);
  h.router.pushMessage({
    tokens: [{ text: 'เดี๋ยวพรุ่งนี้', is_final: false, language: 'th' }],
  });

  // Partner's English sentence MUST NOT be cut in half by our own Thai playback echo
  assert.equal(h.dispatched.length, 0);

  // Partner finishes their sentence cleanly as one turn
  h.router.pushMessage({
    tokens: [
      { text: ' we can leave at seven.', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h.dispatched.length, 1);
  assert.equal(
    h.dispatched[0]?.turn.text,
    'I was thinking maybe we can leave at seven.'
  );
});

test('SpokenOutputEchoTracker drops garbled low-confidence partial AEC echo while keeping clear human replies', () => {
  let now = 1000;
  const tracker = new SpokenOutputEchoTracker({
    now: () => now,
    networkLeadMs: 200,
    tailMs: 1800,
  });

  tracker.noteOutputText(60, 'th', 'เดี๋ยวคืนนี้เราไปกินข้าวร้านเดิมกันนะ');
  tracker.noteAudioEmitted(60, 'th', 2500);
  now = 1800;

  // Garbled AEC echo overlapping ~35-45% with low ASR confidence (0.48) -> dropped as echo
  assert.equal(
    tracker.shouldDropAsEcho('th', 'ไปกินข้าว อะไรสักอย่าง', 1800, true, 2000, 0.48),
    true
  );

  // High-confidence clear human speech with incidental partial overlap (< 0.55) -> kept
  assert.equal(
    tracker.shouldDropAsEcho('th', 'ไปกินข้าว อะไรสักอย่าง', 1800, true, 2000, 0.91),
    false
  );
});

test('SpokenOutputEchoTracker recognizes polite Thai question endings (ไหมคะ/ไหมครับ/มั้ยนะ) for quick replies', () => {
  let now = 1000;
  const tracker = new SpokenOutputEchoTracker({
    now: () => now,
    networkLeadMs: 100,
    tailMs: 1200,
  });

  tracker.noteOutputText(70, 'th', 'คืนนี้อยากกินส้มตำไหมคะ');
  tracker.noteAudioEmitted(70, 'th', 1500);
  tracker.noteClientPlaybackStarted({ turnId: 70, remainingMs: 1500 });
  now = 2600;
  tracker.noteClientPlaybackEnded({ turnId: 70, hardwareTailMs: 120 });

  // Partner replies quickly right after polite question playback finished
  now = 2850;
  assert.equal(
    tracker.shouldDropAsEcho('th', 'ส้มตำ', 2850, true, 3000, 0.92),
    false
  );
});

test('SonioxLanguageLaneRouter ignores leading whitespace tokens during echo risk so later speech is not poisoned', () => {
  const h = createRouterHarness({
    withEchoTracker: true,
    networkLeadMs: 100,
    tailMs: 1200,
  });

  // Playback active -> echo risk high
  h.tracker!.noteOutputText(1, 'partner', 'Hello there');
  h.tracker!.noteAudioEmitted(1, 'partner', 1500);
  h.advance(300);

  // Leading whitespace-only finalized token must NOT create a held caption entry
  h.router.pushMessage({
    tokens: [{ text: ' ', is_final: true, language: 'en' }],
  });
  assert.equal(h.transcripts.length, 0);

  // 4s later, playback long finished -> real speech must stream immediately unheld
  h.advance(5200);
  h.router.pushMessage({
    tokens: [{ text: 'Thanks!', is_final: true, language: 'en' }],
  });
  assert.equal(h.transcripts.length, 1);
  assert.equal(h.transcripts[0]?.text, 'Thanks!');
});

test('SpokenAudioTurnSequencer drains cleanly when complete() is invoked re-entrantly during advance()', () => {
  const events: string[] = [];
  const sequencer = new SpokenAudioTurnSequencer({
    emitAudio: (turnId, chunk) => {
      events.push(`audio:${turnId}:${chunk}`);
      // Re-entrantly complete turn 2 on its first chunk while advance() is draining
      if (turnId === 2 && chunk === 'b1') {
        sequencer.complete(2, false);
      }
    },
    emitComplete: (turnId) => {
      events.push(`complete:${turnId}`);
    },
  });

  sequencer.pushAudio(1, 'a1');
  sequencer.pushAudio(2, 'b1');
  sequencer.pushAudio(2, 'b2');
  sequencer.pushAudio(3, 'c1');
  sequencer.complete(3, false);

  sequencer.complete(1, false);

  assert.deepEqual(events, [
    'audio:1:a1',
    'complete:1',
    'audio:2:b1',
    'complete:2',
    'audio:3:c1',
    'complete:3',
  ]);
  assert.equal(sequencer.speakingTurnId, null);
  assert.equal(sequencer.hasQueuedAudio(), false);
});

test('SpokenOutputEchoTracker covers mobile+Soniox RTT tails (1100/1550ms) and blocks low-confidence post-end suffix quick replies without hurting clear human replies', () => {
  let now = 1000;
  const tracker = new SpokenOutputEchoTracker({ now: () => now });

  tracker.noteOutputText(1, 'partner', 'Are you sure?');
  tracker.noteAudioEmitted(1, 'partner', 1000); // ends ~2250
  now = 2000;
  tracker.noteClientPlaybackEnded({ turnId: 1, hardwareTailMs: 150 }); // actual end = 2150

  // Delayed mobile+Soniox RTT echo arriving 900ms after confirmed end (inside 1100ms provisional tail) -> caught!
  assert.equal(tracker.isEchoRisk('partner', 3050, true), true);
  assert.equal(
    tracker.shouldDropAsEcho('partner', 'Are you sure?', 3050, true, 3150, 0.9),
    true
  );
  // Final-only tail covers up to 1550ms
  assert.equal(tracker.isEchoRisk('partner', 3600, false), true);
  assert.equal(tracker.isEchoRisk('partner', 3800, false), false);

  // Low-confidence (<0.72) AEC suffix leak ("Sure") within +400ms of confirmed end -> dropped!
  assert.equal(
    tracker.shouldDropAsEcho('partner', 'Sure', 2350, true, 2400, 0.58),
    true
  );
  // Clear high-confidence human reply ("Sure") at the same timestamp -> protected!
  assert.equal(
    tracker.shouldDropAsEcho('partner', 'Sure', 2350, true, 2400, 0.91),
    false
  );
});

test('SonioxLanguageLaneRouter preserves turnFirstActivityAt across empty-lane frames during echo risk so finalizing echoes cannot spoof post-playback onset', () => {
  const h = createRouterHarness({ withEchoTracker: true });
  const tracker = h.tracker!;
  // Phone plays "Are you sure?" ending at t=2150
  tracker.noteOutputText(20, 'partner', 'Are you sure?');
  tracker.noteAudioEmitted(20, 'partner', 1000);
  h.advance(600); // t=1600 (during playback)

  // Provisional echo leaks into partner lane during playback
  h.router.pushMessage({
    tokens: [{ text: 'Sure', is_final: false, language: 'en' }],
  });

  // Next frame only carries a Thai token -> partner laneTokens is empty, but echo risk is active!
  h.advance(200); // t=1800
  h.router.pushMessage({
    tokens: [{ text: 'เดี๋ยว', is_final: false, language: 'th' }],
  });

  // Playback finishes at t=2000 (hw tail ends at t=2150)
  h.advance(200); // t=2000
  tracker.noteClientPlaybackEnded({ turnId: 20, hardwareTailMs: 150 });

  // At t=2250 (after playbackEndAt=2150), the leaked "Sure" finalizes — because onset stayed at t=1600,
  // allEndedBeforeSpeech is FALSE and the echo is properly dropped!
  h.advance(250); // t=2250
  h.router.pushMessage({
    tokens: [
      { text: 'Sure', is_final: true, language: 'en', confidence: 0.88 },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h.echoDropped.length, 1);
  assert.equal(h.dispatched.length, 0);
});

test('SonioxLanguageLaneRouter bridges sentence-final Thai loanwords and capitalized "The <Noun>" while notifying onTurnActivity', () => {
  const activities: SonioxLaneId[] = [];
  const hFinalLoan = createRouterHarness();
  hFinalLoan.router.pushMessage({
    tokens: [
      { text: 'ไปกินที่', is_final: true, language: 'th' },
      { text: ' Starbucks', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hFinalLoan.dispatched.length, 1);
  assert.equal(hFinalLoan.dispatched[0]?.lane, 'th');
  assert.equal(hFinalLoan.dispatched[0]?.turn.text, 'ไปกินที่ Starbucks');

  // Capitalized "The Mall" flanked by Thai AND at sentence end stays in Thai lane
  const hTheMall = createRouterHarness();
  hTheMall.router.pushMessage({
    tokens: [
      { text: 'ไป', is_final: true, language: 'th' },
      { text: ' The', is_final: true, language: 'en' },
      { text: ' Mall', is_final: true, language: 'en' },
      { text: ' กัน', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hTheMall.dispatched.length, 1);
  assert.equal(hTheMall.dispatched[0]?.lane, 'th');
  assert.equal(hTheMall.dispatched[0]?.turn.text, 'ไป The Mall กัน');

  const hTheMallEnd = createRouterHarness();
  hTheMallEnd.router.pushMessage({
    tokens: [
      { text: 'ไป', is_final: true, language: 'th' },
      { text: ' The', is_final: true, language: 'en' },
      { text: ' Mall', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hTheMallEnd.dispatched.length, 1);
  assert.equal(hTheMallEnd.dispatched[0]?.lane, 'th');
  assert.equal(hTheMallEnd.dispatched[0]?.turn.text, 'ไป The Mall');

  // Standalone English turn after a completed Thai turn is NOT falsely pulled into Thai lane
  hTheMallEnd.router.pushMessage({
    tokens: [
      { text: 'Starbucks', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hTheMallEnd.dispatched.length, 2);
  assert.equal(hTheMallEnd.dispatched[1]?.lane, 'partner');

  // Optional onTurnActivity fires for each lane receiving speech tokens
  const routerWithActivity = createRouterHarness({
    onTurnActivity: (lane) => activities.push(lane),
  });
  routerWithActivity.router.pushMessage({
    tokens: [
      { text: 'สวัสดี', is_final: false, language: 'th' },
      { text: 'Hello', is_final: false, language: 'en' },
    ],
  });
  assert.deepEqual(activities.sort(), ['partner', 'th']);
});

test('SonioxLanguageLaneRouter bridges embedded Thai nouns inside EN turns, keeps diarized same-speaker code-switches together, and gates stray low-conf 3rd-lang tokens', () => {
  // 1. Symmetric bridging: embedded Thai dish inside English sentence stays in partner lane
  const hMidThai = createRouterHarness();
  hMidThai.router.pushMessage({
    tokens: [
      { text: "Let's eat", is_final: true, language: 'en' },
      { text: ' ส้มตำ', is_final: true, language: 'th' },
      { text: ' tonight', is_final: true, language: 'en' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hMidThai.dispatched.length, 1);
  assert.equal(hMidThai.dispatched[0]?.lane, 'partner');
  assert.equal(hMidThai.dispatched[0]?.turn.text, "Let's eat ส้มตำ tonight");

  // Sentence-final Thai noun inside English turn stays in partner lane when Thai lane is idle
  const hEndThai = createRouterHarness();
  hEndThai.router.pushMessage({
    tokens: [
      { text: 'I love', is_final: true, language: 'en' },
      { text: ' ผัดไทย', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hEndThai.dispatched.length, 1);
  assert.equal(hEndThai.dispatched[0]?.lane, 'partner');
  assert.equal(hEndThai.dispatched[0]?.turn.text, 'I love ผัดไทย');

  // 2. Diarized speaker tags keep multi-word code-switching by Speaker 1 in one turn
  //    while separating Speaker 2 into the opposite lane!
  const hDiar = createRouterHarness();
  hDiar.router.pushMessage({
    tokens: [
      { text: 'เดี๋ยวเราไป', is_final: true, language: 'th', speaker: '1' },
      { text: ' I think we should go', is_final: true, language: 'en', speaker: '1' },
      { text: ' กันนะ', is_final: true, language: 'th', speaker: '1' },
      { text: 'Sounds good!', is_final: true, language: 'en', speaker: '2' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hDiar.dispatched.length, 2);
  const thTurn = hDiar.dispatched.find((d) => d.lane === 'th');
  const enTurn = hDiar.dispatched.find((d) => d.lane === 'partner');
  assert.equal(thTurn?.turn.text, 'เดี๋ยวเราไป I think we should go กันนะ');
  assert.equal(enTurn?.turn.text, 'Sounds good!');

  // 3. Explicit third-language LID token is gated BEFORE routing regardless of confidence
  assert.equal(
    isStrayThirdLanguageNoiseToken(
      { text: 'kiitos', is_final: true, language: 'fi', confidence: 0.45 },
      'en'
    ),
    true
  );
  assert.equal(
    isStrayThirdLanguageNoiseToken(
      { text: 'Gracias', is_final: true, language: 'es', confidence: 0.96 },
      'en'
    ),
    true
  );
  assert.equal(
    isStrayThirdLanguageNoiseToken(
      { text: 'Gracias', is_final: true, language: 'es' },
      'en'
    ),
    true
  );
  const hThirdLang = createRouterHarness();
  hThirdLang.router.pushMessage({
    tokens: [
      { text: 'kiitos', is_final: true, language: 'fi', confidence: 0.45 },
      { text: 'Gracias', is_final: true, language: 'es', confidence: 0.98 },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hThirdLang.dispatched.length, 0);

  // Manual / directional (non-lane) router streams also never ingest explicit third-language tokens.
  const hManualStray = createRouterHarness({
    direction: 'en-to-th',
    turnMode: 'manual',
  });
  hManualStray.router.pushMessage({
    tokens: [
      { text: 'Xin chào', is_final: true, language: 'vi', confidence: 0.99 },
      { text: ' Gracias', is_final: true, language: 'es', confidence: 0.98 },
      { text: '<fin>', is_final: true },
    ],
  });
  assert.equal(hManualStray.dispatched.length, 0);
});

test('Estonian partner keeps English loanwords and Finnish-mis-tagged Latin tokens while dropping foreign scripts, and short ET replies do not trigger echo oscillation', () => {
  // Estonians mix English brands/loanwords and Soniox mis-tags Estonian as Finnish.
  assert.equal(
    isStrayThirdLanguageNoiseToken(
      { text: 'Bolt', is_final: true, language: 'en', confidence: 0.2 },
      'et'
    ),
    false
  );
  assert.equal(
    isStrayThirdLanguageNoiseToken(
      { text: 'Tere', is_final: true, language: 'fi', confidence: 0.2 },
      'et'
    ),
    false
  );
  // Truly foreign scripts / non-Latin third languages still drop.
  assert.equal(
    isStrayThirdLanguageNoiseToken(
      { text: 'Привет', is_final: true, language: 'ru', confidence: 0.99 },
      'et'
    ),
    true
  );
  assert.equal(
    isStrayThirdLanguageNoiseToken(
      { text: 'مرحبا', is_final: true, language: 'ar', confidence: 0.99 },
      'et'
    ),
    true
  );
  // Non-exempt third-language Latin token is gated regardless of confidence.
  assert.equal(
    isStrayThirdLanguageNoiseToken(
      { text: 'Gracias', is_final: true, language: 'es', confidence: 0.4 },
      'et'
    ),
    true
  );
  assert.equal(
    isStrayThirdLanguageNoiseToken(
      { text: 'Gracias', is_final: true, language: 'es', confidence: 0.97 },
      'et'
    ),
    true
  );

  const hEt = createRouterHarness({ partnerLang: 'et' });
  hEt.router.pushMessage({
    tokens: [
      { text: 'Bolt ', is_final: true, language: 'en', confidence: 0.3 },
      { text: 'tuleb', is_final: true, language: 'fi', confidence: 0.3 },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hEt.dispatched.length, 1);
  assert.equal(hEt.dispatched[0]?.lane, 'partner');
  assert.equal(hEt.dispatched[0]?.turn.text, 'Bolt tuleb');

  // Short ET quick replies are exempt from consecutive-turn echo oscillation.
  assert.equal(detectEchoOscillation('Kas sa palun tuled?', 'palun', 1500), false);
  assert.equal(detectEchoOscillation('Oota mind', 'oota', 1500), false);
  assert.equal(detectEchoOscillation('Mis see on?', 'mis', 1500), false);
  assert.equal(detectEchoOscillation('Halba mõtet', 'halba', 1500), false);
  assert.equal(detectEchoOscillation('Noh olgu', 'noh', 1500), false);
  // Exact normalized repeat of the entire just-played short output is speaker
  // feedback, never a protected quick reply.
  assert.equal(detectEchoOscillation('Mhm', 'mhm', 1500), true);
  assert.equal(detectEchoOscillation('โอเค', 'โอเค', 1500), true);
  assert.equal(detectEchoOscillation('ไปกินข้าวกันไหม', 'โอเค', 1500), false);
});

test('SpokenOutputEchoTracker calibrates raw confidence and detectEchoOscillation catches consecutive-turn feedback loops', () => {
  let now = 1000;
  const tracker = new SpokenOutputEchoTracker({ now: () => now, partnerLang: 'en' });
  tracker.noteOutputText(1, 'partner', 'Are you sure?');
  tracker.noteAudioEmitted(1, 'partner', 1000);
  now = 2000;
  tracker.noteClientPlaybackEnded({ turnId: 1, hardwareTailMs: 150 });

  // Raw confidence 0.76 in EN calibrates down to ~0.701 (< 0.72) -> drops AEC suffix leak!
  assert.equal(
    tracker.shouldDropAsEcho('partner', 'Sure', 2350, true, 2400, 0.76),
    true
  );

  // Echo oscillation detection
  assert.equal(
    detectEchoOscillation('คืนนี้เราไปกินข้าวกันนะ', 'คืนนี้เราไปกินข้าวกันนะ', 1500),
    true
  );
  assert.equal(
    tracker.detectEchoOscillation('Let us meet at Siam tonight', 'meet at Siam tonight', 2200),
    true
  );
  // Short quick replies or expired windows (> 8s) are NOT flagged as oscillation
  assert.equal(detectEchoOscillation('Are you sure?', 'Sure', 1200), false);
  // Exact echo of a just-played short quick reply IS caught within the tight
  // 2s acoustic feedback window (breaks "โอเค" feedback loops)...
  assert.equal(detectEchoOscillation('โอเค', 'โอเค', 500), true);
  assert.equal(detectEchoOscillation('โอเค', 'โอเค', 2_000), true);
  assert.equal(detectEchoOscillation('ok', 'ok', 2_000), true);
  assert.equal(detectEchoOscillation('ใช่', 'ใช่', 2_000), true);
  assert.equal(detectEchoOscillation('Mhm', 'mhm', 1_500), true);
  // ...but a genuine human quick reply 2.5-8s later passes.
  assert.equal(detectEchoOscillation('โอเค', 'โอเค', 2_500), false);
  assert.equal(detectEchoOscillation('ok', 'ok', 2_500), false);
  assert.equal(detectEchoOscillation('ใช่', 'ใช่', 8_000), false);
  assert.equal(detectEchoOscillation('Mhm', 'mhm', 2_001), false);
  assert.equal(
    detectEchoOscillation('Let us meet at Siam tonight', 'Let us meet at Siam tonight', 9500),
    false
  );

  // Exact short-output speaker echo is dropped; genuine quick reply to a longer
  // question ("ไปกินข้าวกันไหม" -> "โอเค") remains protected.
  let nowShortEcho = 1000;
  const shortEcho = new SpokenOutputEchoTracker({
    now: () => nowShortEcho,
    partnerLang: 'en',
    networkLeadMs: 0,
    tailMs: 1800,
  });
  shortEcho.noteOutputText(2, 'th', 'โอเค');
  shortEcho.noteAudioEmitted(2, 'th', 600);
  nowShortEcho = 1800;
  shortEcho.noteClientPlaybackEnded({ turnId: 2, hardwareTailMs: 0 }); // end 1880
  assert.equal(
    shortEcho.shouldDropAsEcho('th', 'โอเค', 1900, true, 1900, 0.95),
    true
  );
  assert.equal(
    shortEcho.shouldDropAsEcho('th', 'โอเค', 2531, true, 2531, 0.95),
    false
  );

  let now2 = 1000;
  const question = new SpokenOutputEchoTracker({
    now: () => now2,
    partnerLang: 'en',
    networkLeadMs: 0,
    tailMs: 1800,
  });
  question.noteOutputText(3, 'th', 'ไปกินข้าวกันไหม');
  question.noteAudioEmitted(3, 'th', 1200);
  now2 = 2200;
  question.noteClientPlaybackEnded({ turnId: 3, hardwareTailMs: 0 }); // end 2280
  assert.equal(
    question.shouldDropAsEcho('th', 'โอเค', 2300, true, 2300, 0.95),
    false
  );
});

test('SonioxLanguageLaneRouter splits back-to-back partner speakers on speaker_change in Gathering Mode and lets bilingual guests switch from partner language to Thai without breaking bridged Thai dish nouns', () => {
  // 1. Gathering Mode splitOnSpeakerChange on partner lane splits Speaker 1 and Speaker 2 cleanly
  const dispatched: Array<{ lane: SonioxLaneId; turnId: number; text: string; speaker?: string; reason: string }> = [];
  const router = new SonioxLanguageLaneRouter({
    direction: 'auto',
    partnerLang: 'et',
    turnMode: 'auto',
    splitOnSpeakerChange: true,
    callbacks: {
      onInputTranscript: () => {},
      onDispatchTurn: (turn, turnId, lane) =>
        dispatched.push({
          lane,
          turnId,
          text: turn.text,
          speaker: turn.speaker,
          reason: turn.reason,
        }),
      onEmptyTurnComplete: () => {},
    },
  });

  router.pushMessage({
    tokens: [
      { text: 'Tere kõigile!', is_final: true, language: 'et', speaker: '1', start_ms: 0, end_ms: 600 },
      { text: 'Kas toit on hea?', is_final: true, language: 'et', speaker: '2', start_ms: 650, end_ms: 1400 },
      { text: '<end>', is_final: true },
    ],
  });

  assert.equal(dispatched.length, 2);
  assert.equal(dispatched[0]?.lane, 'partner');
  assert.equal(dispatched[0]?.speaker, '1');
  assert.equal(dispatched[0]?.text, 'Tere kõigile!');
  assert.equal(dispatched[0]?.reason, 'speaker_change');
  assert.equal(dispatched[1]?.lane, 'partner');
  assert.equal(dispatched[1]?.speaker, '2');
  assert.equal(dispatched[1]?.text, 'Kas toit on hea?');
  assert.notEqual(dispatched[0]?.turnId, dispatched[1]?.turnId);

  // 2. Bilingual guest (speaker '1') switches from Estonian/English to unambiguous Thai sentence
  //    (both in the same frame and across frames while activeSpeakerLane holds 'partner') -> routes to 'th' lane!
  dispatched.length = 0;
  router.pushMessage({
    tokens: [
      { text: 'Tere kõigile!', is_final: true, language: 'et', speaker: '1', start_ms: 2000, end_ms: 2400 },
    ],
  });
  router.pushMessage({
    tokens: [
      { text: 'เดี๋ยวเราไปกินข้าวกันนะ', is_final: true, language: 'th', speaker: '1', start_ms: 2450, end_ms: 3400 },
      { text: '<end>', is_final: true },
    ],
  });
  const partnerTurn = dispatched.find((d) => d.lane === 'partner');
  const thaiTurn = dispatched.find((d) => d.lane === 'th');
  assert.equal(partnerTurn?.text, 'Tere kõigile!');
  assert.equal(thaiTurn?.text, 'เดี๋ยวเราไปกินข้าวกันนะ');
  router.dispose();

  // 3. 1-2 word bridged Thai dish noun inside partner-language speech by diarized speaker '1' still bridges cleanly!
  const hDish = createRouterHarness();
  hDish.router.pushMessage({
    tokens: [
      { text: "Let's order", is_final: true, language: 'en', speaker: '1' },
      { text: ' ส้มตำ', is_final: true, language: 'th', speaker: '1' },
      { text: ' tonight', is_final: true, language: 'en', speaker: '1' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(hDish.dispatched.length, 1);
  assert.equal(hDish.dispatched[0]?.lane, 'partner');
  assert.equal(hDish.dispatched[0]?.turn.text, "Let's order ส้มตำ tonight");
  hDish.router.dispose();
});

test('SpokenOutputEchoTracker.replaceOutputText swaps echo reference text for polished speech', () => {
  let now = 1_000;
  const tracker = new SpokenOutputEchoTracker({
    now: () => now,
    networkLeadMs: 0,
    tailMs: 1_500,
  });
  tracker.noteOutputText(1, 'th', 'สวัสดีครับ');
  tracker.noteAudioEmitted(1, 'th', 1_000);
  now = 1_200;
  assert.ok(tracker.echoScore('th', 'สวัสดีครับ', 1_000) > 0.9);
  tracker.replaceOutputText(1, 'th', 'เปิดประตู');
  assert.equal(tracker.echoScore('th', 'สวัสดีครับ', 1_000), 0);
  assert.ok(tracker.echoScore('th', 'เปิดประตู', 1_000) > 0.9);
  assert.equal(tracker.shouldDropAsEcho('th', 'เปิดประตู', 1_000), true);
});

test('flushBeforeSocketSwap cancels coalescer hold timers so rotation cannot burst stale Thai turns', () => {
  const h = createRouterHarness();
  h.router.pushMessage({
    tokens: [
      // Dangling EN connector + Thai connector both normally enter coalescer holds.
      { text: 'I want to go because', is_final: true, language: 'en' },
      { text: ' ', is_final: true },
      { text: 'ก็เลย', is_final: true, language: 'th' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.ok(h.pendingTimerCount() > 0, 'expected coalescer hold timer before flush');
  assert.equal(h.dispatched.length, 0);
  h.router.flushBeforeSocketSwap(false);
  assert.equal(h.dispatched.length, 2, 'both lanes dispatch immediately on swap flush');
  assert.equal(h.pendingTimerCount(), 0, 'no stale coalescer hold timer may outlive swap flush');
  // Advancing wall clock later must not fire duplicate/burst turns.
  h.advance(5_000);
  assert.equal(h.dispatched.length, 2);
  assert.equal(h.pendingTimerCount(), 0);
});

function createDuplexProbeRouter(opts?: {
  direction?: 'auto' | 'en-to-th';
  turnMode?: 'auto' | 'manual';
  withEchoTracker?: boolean;
}) {
  let nowMs = 1000;
  let nextTimerId = 1;
  const timers = new Map<number, { fireAt: number; fn: () => void }>();
  const inputs: Array<{ text: string; turnId: number; lane?: SonioxLaneId }> = [];
  const provisionals: Array<{ text: string; turnId: number; lane?: SonioxLaneId }> = [];
  const dispatched: Array<{ turnId: number; text: string; lane: SonioxLaneId }> = [];
  const emptyCompleted: number[] = [];
  const emptyMeta: Array<{
    turnId: number;
    lane?: SonioxLaneId;
    meta?: SonioxLaneEmptyCompletionMeta;
  }> = [];
  const echoDropped: number[] = [];
  const activities: SonioxLaneId[] = [];
  const strayNoiseCounts: number[] = [];
  const now = () => nowMs;
  const tracker = opts?.withEchoTracker
    ? new SpokenOutputEchoTracker({ now, networkLeadMs: 200, tailMs: 1500 })
    : undefined;
  const router = new SonioxLanguageLaneRouter({
    direction: opts?.direction ?? 'auto',
    partnerLang: 'en',
    turnMode: opts?.turnMode ?? 'auto',
    echoGuard: tracker,
    now,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fireAt: nowMs + ms, fn });
      return id;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
    callbacks: {
      onInputTranscript: (text, turnId, lane) =>
        inputs.push({ text, turnId, lane }),
      onProvisionalTranscript: (text, turnId, lane) =>
        provisionals.push({ text, turnId, lane }),
      onDispatchTurn: (turn, turnId, lane) =>
        dispatched.push({ turnId, text: turn.text, lane }),
      onEmptyTurnComplete: (turnId, lane, meta) => {
        emptyCompleted.push(turnId);
        emptyMeta.push({ turnId, lane, meta });
      },
      onEchoDropped: (_turn, turnId) => echoDropped.push(turnId),
      onTurnActivity: (lane) => activities.push(lane),
      onStrayNoiseTokens: (count) => strayNoiseCounts.push(count),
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
  return {
    router,
    tracker,
    inputs,
    provisionals,
    dispatched,
    emptyCompleted,
    emptyMeta,
    echoDropped,
    activities,
    strayNoiseCounts,
    advance,
  };
}

test('lane router empty-token retraction, single-lane metadata-only handling, and stray-noise-only frames lock current behavior', () => {
  // 1. Lane mode: explicit tokens:[] retracts provisional captions cleanly.
  const laneProbe = createDuplexProbeRouter();
  laneProbe.router.pushMessage({
    tokens: [{ text: 'Hel', is_final: false, language: 'en' }],
  });
  assert.equal(laneProbe.router.hasPendingText(), true);
  assert.deepEqual(laneProbe.provisionals, [
    { text: 'Hel', turnId: 1, lane: 'partner' },
  ]);
  const laneEmpty = laneProbe.router.pushMessage({ tokens: [] });
  assert.equal(laneEmpty.hadInputDelta, false);
  assert.equal(laneEmpty.completedTurn, false);
  assert.equal(laneProbe.router.hasPendingText(), false);
  assert.deepEqual(laneProbe.provisionals, [
    { text: 'Hel', turnId: 1, lane: 'partner' },
    { text: '', turnId: 1, lane: 'partner' },
  ]);

  // 2. Single-lane mode: metadata-only frame omitting tokens must NOT synthesize
  //    tokens:[] and wipe live provisional captions; explicit tokens:[] still retracts.
  const singleMeta = createDuplexProbeRouter({ turnMode: 'manual' });
  assert.equal(singleMeta.router.laneMode, false);
  singleMeta.router.pushMessage({
    tokens: [{ text: 'Hel', is_final: false, language: 'en' }],
  });
  assert.equal(singleMeta.router.hasPendingText(), true);
  singleMeta.router.pushMessage({ total_audio_proc_ms: 900 });
  assert.equal(singleMeta.router.hasPendingText(), true);
  singleMeta.router.pushMessage({ tokens: [] });
  assert.equal(singleMeta.router.hasPendingText(), false);
  singleMeta.router.markPendingFlush();
  const metaFin = singleMeta.router.pushMessage({
    tokens: [{ text: '<fin>', is_final: true }],
  });
  assert.equal(metaFin.completedTurn, false);
  assert.equal(singleMeta.dispatched.length, 0);

  const singleExplicit = createDuplexProbeRouter({ turnMode: 'manual' });
  singleExplicit.router.pushMessage({
    tokens: [{ text: 'Hel', is_final: false, language: 'en' }],
  });
  singleExplicit.router.pushMessage({ tokens: [] });
  assert.equal(singleExplicit.router.hasPendingText(), false);

  // 3. Stray third-language noise-only frames: counted, filtered, no activity/input/dispatch.
  const strayLane = createDuplexProbeRouter();
  const strayResult = strayLane.router.pushMessage({
    tokens: [
      { text: 'xin chào', is_final: true, language: 'vi' },
      { text: 'Gracias', is_final: false, language: 'es' },
    ],
  });
  assert.equal(strayResult.hadInputDelta, false);
  assert.equal(strayResult.completedTurn, false);
  assert.deepEqual(strayLane.strayNoiseCounts, [2]);
  assert.deepEqual(strayLane.inputs, []);
  assert.deepEqual(strayLane.dispatched, []);
  assert.deepEqual(strayLane.activities, []);
  assert.equal(strayLane.router.hasPendingText(), false);

  const straySingle = createDuplexProbeRouter({ direction: 'en-to-th' });
  straySingle.router.pushMessage({
    tokens: [{ text: 'xin chào', is_final: true, language: 'vi' }],
  });
  assert.deepEqual(straySingle.strayNoiseCounts, [1]);
  assert.deepEqual(straySingle.inputs, []);
  assert.deepEqual(straySingle.activities, []);
});

test('SpokenOutputEchoTracker updateTuning clamps floors and noteClientPlaybackEnded without turnId confirms only started audio', () => {
  let now = 1000;
  const tracker = new SpokenOutputEchoTracker({
    now: () => now,
    networkLeadMs: 0,
    tailMs: 1800,
    confirmedProvisionalTailMs: 1100,
    confirmedFinalTailMs: 1550,
  });
  tracker.noteOutputText(1, 'partner', 'abcdxxxx');
  tracker.noteAudioEmitted(1, 'partner', 1000); // audible 1000..2000

  // Containment of "abcdef" against "abcdxxxx" is exactly 2/4 (0.5).
  assert.equal(tracker.shouldDropAsEcho('partner', 'abcdef', 1000, false), false);
  tracker.updateTuning({ dropMinScore: 0 }); // clamped up to floor 0.05
  assert.equal(tracker.shouldDropAsEcho('partner', 'abcdef', 1000, false), true);
  tracker.updateTuning({ dropMinScore: Number.NaN }); // ignored
  assert.equal(tracker.shouldDropAsEcho('partner', 'abcdef', 1000, false), true);
  tracker.updateTuning({ dropMinScore: Number.POSITIVE_INFINITY }); // ignored
  assert.equal(tracker.shouldDropAsEcho('partner', 'abcdef', 1000, false), true);
  tracker.updateTuning({ dropMinScore: 0.9 });
  assert.equal(tracker.shouldDropAsEcho('partner', 'abcdef', 1000, false), false);
  tracker.updateTuning({ dropMinScore: 0.2 });
  assert.equal(tracker.shouldDropAsEcho('partner', 'abcdef', 1000, false), true);
  tracker.updateTuning({ dropMinScore: -1 }); // ignored
  assert.equal(tracker.shouldDropAsEcho('partner', 'abcdef', 1000, false), true);
  tracker.updateTuning({ dropMinScore: 5 }); // clamped to 1
  assert.equal(tracker.shouldDropAsEcho('partner', 'abcdef', 1000, false), false);

  // tailMs rounding and invalid-value rejection (default clientHardwareTailMs=200 lead
  // makes the emitted clip audible 1000..2200).
  tracker.updateTuning({ tailMs: 100 });
  assert.equal(tracker.isEchoRisk('partner', 2300, false), true);
  assert.equal(tracker.isEchoRisk('partner', 2301, false), false);
  tracker.updateTuning({ tailMs: -1 });
  assert.equal(tracker.isEchoRisk('partner', 2301, false), false);
  tracker.updateTuning({ tailMs: Number.NaN });
  assert.equal(tracker.isEchoRisk('partner', 2301, false), false);
  tracker.updateTuning({ tailMs: 100.6 }); // rounds to 101
  assert.equal(tracker.isEchoRisk('partner', 2301, false), true);
  assert.equal(tracker.isEchoRisk('partner', 2302, false), false);

  // noteClientPlaybackEnded without turnId confirms only entries whose firstAudioAt <= now.
  let now2 = 1000;
  const tracker2 = new SpokenOutputEchoTracker({
    now: () => now2,
    networkLeadMs: 0,
    tailMs: 1800,
    confirmedProvisionalTailMs: 1100,
    confirmedFinalTailMs: 1550,
  });
  tracker2.noteOutputText(1, 'partner', 'Yes');
  tracker2.noteAudioEmitted(1, 'partner', 1000); // audible 1000..2000
  tracker2.noteOutputText(2, 'th', 'ครับ');
  tracker2.noteAudioEmitted(2, 'th', 500); // queued audible 2000..2500
  now2 = 1500;
  tracker2.noteClientPlaybackEnded({}); // default hw tail 200 -> actualEndAt 1700
  // Entry 1 confirmed at 1700: final tail 1550 -> 3250, provisional tail 1100 -> 2800.
  assert.equal(tracker2.isEchoRisk('partner', 3250, false), true);
  assert.equal(tracker2.isEchoRisk('partner', 3251, false), false);
  assert.equal(tracker2.isEchoRisk('partner', 2800, true), true);
  assert.equal(tracker2.isEchoRisk('partner', 2801, true), false);
  // Entry 2 (audible 2000..2700) had not started by now2=1500, so it keeps the full
  // unconfirmed 1800ms tail.
  assert.equal(tracker2.isEchoRisk('th', 4500, false), true);
  assert.equal(tracker2.isEchoRisk('th', 4501, false), false);
});

test('SpokenOutputEchoTracker garbled low-confidence, question-reply 400/500ms boundaries, and cross-lane contributing-entry protection', () => {
  // Garbled low-confidence echo path: score 0.5 passes low-conf floor 0.3 but not default 0.55.
  let now = 1000;
  const garbled = new SpokenOutputEchoTracker({
    now: () => now,
    networkLeadMs: 0,
    tailMs: 1800,
  });
  garbled.noteOutputText(1, 'partner', 'abcdxxxx');
  garbled.noteAudioEmitted(1, 'partner', 1000);
  // Calibrated confidence threshold is strict (< 0.62).
  assert.equal(
    garbled.shouldDropAsEcho('partner', 'abcdef', 1000, false, 2000, 0.62, true),
    false
  );
  assert.equal(
    garbled.shouldDropAsEcho('partner', 'abcdef', 1000, false, 2000, 0.619, true),
    true
  );
  // Raw EN confidence 0.6 calibrates below 0.62 -> garbled drop; 0.7 calibrates above -> keep.
  assert.equal(
    garbled.shouldDropAsEcho('partner', 'abcdef', 1000, false, 2000, 0.6, false),
    true
  );
  assert.equal(
    garbled.shouldDropAsEcho('partner', 'abcdef', 1000, false, 2000, 0.7, false),
    false
  );

  // Standalone quick reply suffix leak boundary at exactly +400ms after confirmed end.
  let now2 = 1000;
  const suffix = new SpokenOutputEchoTracker({
    now: () => now2,
    networkLeadMs: 0,
    tailMs: 1800,
  });
  suffix.noteOutputText(1, 'partner', 'Are you sure?');
  suffix.noteAudioEmitted(1, 'partner', 1000); // ends 2000
  now2 = 2000;
  suffix.noteClientPlaybackEnded({ turnId: 1, hardwareTailMs: 0 }); // hw floor 80 -> end 2080
  const end1 = 2080;
  assert.equal(
    suffix.shouldDropAsEcho('partner', 'Sure', end1 + 400, true, end1 + 400, 0.5),
    true
  );
  assert.equal(
    suffix.shouldDropAsEcho('partner', 'Sure', end1 + 401, true, end1 + 401, 0.5),
    false
  );
  assert.equal(
    suffix.shouldDropAsEcho('partner', 'Sure', end1 + 400, true, end1 + 400, 0.95),
    false
  );

  // English question noun reply protection boundary at exactly +500ms after confirmed end.
  let now3 = 1000;
  const question = new SpokenOutputEchoTracker({
    now: () => now3,
    networkLeadMs: 0,
    tailMs: 1800,
  });
  question.noteOutputText(1, 'partner', 'Do you want coffee?');
  question.noteAudioEmitted(1, 'partner', 1000);
  now3 = 2000;
  question.noteClientPlaybackEnded({ turnId: 1, hardwareTailMs: 0 }); // end 2080
  const end2 = 2080;
  assert.equal(
    question.shouldDropAsEcho('partner', 'coffee', end2 + 499, true, end2 + 499, 0.95),
    true
  );
  assert.equal(
    question.shouldDropAsEcho('partner', 'coffee', end2 + 500, true, end2 + 500, 0.95),
    false
  );
  assert.equal(
    question.shouldDropAsEcho('partner', 'coffee', end2 + 500, true, end2 + 500, 0.5),
    true
  );

  // Cross-lane echo: non-participating unrelated entry must not poison quick-reply protection.
  let now4 = 1000;
  const cross = new SpokenOutputEchoTracker({
    now: () => now4,
    networkLeadMs: 0,
    tailMs: 1800,
  });
  cross.noteOutputText(2, 'th', 'Sure');
  cross.noteAudioEmitted(2, 'th', 500); // audible 1000..1500
  now4 = 1500;
  cross.noteClientPlaybackEnded({ turnId: 2, hardwareTailMs: 0 }); // end 1580 confirmed
  now4 = 1500;
  cross.noteOutputText(1, 'th', 'Starbucks');
  cross.noteAudioEmitted(1, 'th', 1000); // queued audible 1500..2500, unconfirmed
  now4 = 1600;
  // Quick reply "Sure" overlaps both entries, but only entry 2 contributes >= 0.4 and is ended.
  assert.equal(cross.shouldDropCrossLaneEcho('partner', 'Sure', 1600, false, 1600), false);
  // Before entry 2's confirmed end it is not protected.
  assert.equal(cross.shouldDropCrossLaneEcho('partner', 'Sure', 1500, false, 1600), true);
  // Non-quick-reply cross-lane echo still drops.
  assert.equal(
    cross.shouldDropCrossLaneEcho('partner', 'Starbucks', 1600, false, 1600),
    true
  );
  // Lane 'all' and <3 compact chars never cross-lane drop.
  assert.equal(cross.shouldDropCrossLaneEcho('all', 'Starbucks', 1600, false, 1600), false);
  assert.equal(cross.shouldDropCrossLaneEcho('partner', 'Su', 1600, false, 1600), false);
});

test('SpokenAudioTurnSequencer cancelAll/cancelTurn handle suppressed and completed queued turns', () => {
  const events: string[] = [];
  const seq = new SpokenAudioTurnSequencer({
    emitAudio: (turnId, chunk) => events.push(`a${turnId}:${chunk}`),
    emitComplete: (turnId, empty) =>
      events.push(`c${turnId}${empty === undefined ? '' : empty ? ':empty' : ':full'}`),
  });
  seq.pushAudio(1, 'one');
  for (let id = 2; id <= 8; id++) {
    seq.pushAudio(id, `c${id}`);
  }
  // Turn 2 was evicted/suppressed by the 6-queued-turn cap; cancelTurn cannot target it.
  assert.equal(seq.cancelTurn(2), false);
  assert.equal(seq.cancelTurn(3), true);
  seq.complete(4, false); // completed while still queued behind Turn 1
  const cancelled = seq.cancelAll();
  assert.deepEqual(cancelled, [1, 2, 4, 5, 6, 7, 8]);
  assert.equal(seq.speakingTurnId, null);
  assert.equal(seq.hasQueuedAudio(), false);
  // emitComplete is strictly idempotent per turnId: late complete for Turn 4 is ignored.
  assert.deepEqual(events, ['a1:one', 'c4:full']);
  seq.complete(4, false);
  seq.complete(2, false);
  assert.deepEqual(events, ['a1:one', 'c4:full', 'c2:full']);
  // Turn 2 already completed, so late audio for it must not restart speaking.
  seq.pushAudio(2, 'late');
  assert.equal(seq.speakingTurnId, null);
  assert.deepEqual(events, ['a1:one', 'c4:full', 'c2:full']);
});

test('SonioxLanguageLaneRouter updateDevConfig toggles laneIdleFlushMs reset and splitOnSpeakerChange per lane', () => {
  // Custom laneIdleFlushMs=100 flushes quiet finalized lane during cross-talk after 100ms.
  const custom = createRouterHarness();
  custom.router.updateDevConfig({ laneIdleFlushMs: 100 });
  custom.router.pushMessage({
    tokens: [{ text: 'ไปกินข้าว', is_final: true, language: 'th' }],
  });
  custom.advance(60);
  custom.router.pushMessage({
    tokens: [{ text: 'I am', is_final: false, language: 'en' }],
  });
  custom.advance(41);
  custom.router.pushMessage({
    tokens: [{ text: ' talking', is_final: false, language: 'en' }],
  });
  assert.equal(custom.dispatched.length, 1);
  assert.equal(custom.dispatched[0]?.lane, 'th');

  // null resets to default LANE_IDLE_FLUSH_MS (1500ms), so 101ms no longer flushes.
  const reset = createRouterHarness();
  reset.router.updateDevConfig({ laneIdleFlushMs: 100 });
  reset.router.updateDevConfig({ laneIdleFlushMs: null });
  reset.router.pushMessage({
    tokens: [{ text: 'ไปกินข้าว', is_final: true, language: 'th' }],
  });
  reset.advance(1000);
  reset.router.pushMessage({
    tokens: [{ text: 'I am', is_final: false, language: 'en' }],
  });
  reset.advance(501);
  reset.router.pushMessage({
    tokens: [{ text: ' talking', is_final: false, language: 'en' }],
  });
  assert.equal(reset.dispatched.length, 1);
  assert.equal(reset.dispatched[0]?.lane, 'th');

  // splitOnSpeakerChange affects partner lane by default, th lane only with AllLanes.
  const split = createRouterHarness();
  split.router.updateDevConfig({ splitOnSpeakerChange: true });
  split.router.pushMessage({
    tokens: [
      { text: 'Hello', is_final: true, language: 'en', speaker: '1' },
      { text: 'Hi', is_final: true, language: 'en', speaker: '2' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(split.dispatched.length, 2);
  assert.deepEqual(
    split.dispatched.map((d) => d.turn.text),
    ['Hello', 'Hi']
  );
  split.router.pushMessage({
    tokens: [
      { text: 'สวัสดีครับ', is_final: true, language: 'th', speaker: '1' },
      { text: 'ขอบคุณครับ', is_final: true, language: 'th', speaker: '2' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(split.dispatched.length, 3);
  assert.equal(split.dispatched[2]?.lane, 'th');
  assert.equal(split.dispatched[2]?.turn.text, 'สวัสดีครับขอบคุณครับ');

  split.router.updateDevConfig({
    splitOnSpeakerChange: true,
    splitOnSpeakerChangeAllLanes: true,
  });
  split.router.pushMessage({
    tokens: [
      { text: 'สวัสดีครับ', is_final: true, language: 'th', speaker: '1' },
      { text: 'ขอบคุณครับ', is_final: true, language: 'th', speaker: '2' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(split.dispatched.length, 5);
  assert.deepEqual(
    split.dispatched.slice(3).map((d) => d.turn.text),
    ['สวัสดีครับ', 'ขอบคุณครับ']
  );
});

test('SonioxLanguageLaneRouter flushBeforeSocketSwap(true), multi-lane forceFlush, and partially active handleMissingTurn', () => {
  // Fresh lane-mode router: flushBeforeSocketSwap(true) emits one empty completion; repeat is suppressed.
  const empty = createRouterHarness();
  empty.router.flushBeforeSocketSwap(true);
  assert.deepEqual(empty.emptyCompleted, [1]);
  empty.router.flushBeforeSocketSwap(true);
  assert.deepEqual(empty.emptyCompleted, [1]);

  // Partially active lane: only th lane has an active ASR turn -> only it settles empty.
  const partial = createRouterHarness();
  partial.router.pushMessage({
    tokens: [{ text: 'สวัสดี', is_final: true, language: 'th' }],
  });
  assert.equal(partial.dispatched.length, 0);
  partial.router.handleMissingTurn(true);
  assert.deepEqual(partial.emptyCompleted, [1]);

  // Multi-lane forceFlush dispatches both lanes' finalized text immediately.
  const multi = createRouterHarness();
  multi.router.pushMessage({
    tokens: [
      { text: 'Hello', is_final: true, language: 'en' },
      { text: 'สวัสดี', is_final: true, language: 'th' },
    ],
  });
  assert.equal(multi.dispatched.length, 0);
  multi.router.forceFlush(true);
  assert.equal(multi.dispatched.length, 2);
  assert.deepEqual(
    multi.dispatched.map((d) => ({ lane: d.lane, text: d.turn.text })),
    [
      { lane: 'partner', text: 'Hello' },
      { lane: 'th', text: 'สวัสดี' },
    ]
  );
  assert.deepEqual(multi.emptyCompleted, []);

  // Empty lane-mode forceFlush(true) falls back to a single empty completion.
  const emptyForce = createRouterHarness();
  emptyForce.router.forceFlush(true);
  assert.deepEqual(emptyForce.emptyCompleted, [1]);
});

test('SonioxLanguageLaneRouter gatheringMode uses 2-token Thai hysteresis, flicker immunity, pause-gap split, and streams active speakerId', () => {
  const inputs: Array<{
    text: string;
    turnId: number;
    lane?: SonioxLaneId;
    speakerId?: string;
  }> = [];
  const h = createRouterHarness({
    direction: 'auto',
    partnerLang: 'et',
    gatheringMode: true,
    splitOnSpeakerChange: true,
    splitOnSpeakerChangeAllLanes: true,
    onInputTranscript: (text, turnId, lane, speakerId) =>
      inputs.push({ text, turnId, lane, speakerId }),
  });

  // 1-token Thai diarization flicker must NOT split or overwrite active speaker.
  h.router.pushMessage({
    tokens: [
      { text: 'สวัสดี', is_final: true, language: 'th', speaker: '1', start_ms: 0, end_ms: 400 },
    ],
  });
  assert.equal(
    inputs.find((i) => i.text === 'สวัสดี')?.speakerId,
    '1',
    'Live Thai input delta should carry active speakerId'
  );
  h.router.pushMessage({
    tokens: [
      { text: 'ครับ', is_final: true, language: 'th', speaker: '2', start_ms: 400, end_ms: 700 },
    ],
  });
  assert.equal(inputs.find((i) => i.text === 'ครับ')?.speakerId, '1');
  assert.equal(h.dispatched.length, 0);
  h.router.pushMessage({
    tokens: [
      { text: 'นะ', is_final: true, language: 'th', speaker: '1', start_ms: 700, end_ms: 900 },
    ],
  });
  h.router.pushMessage({ tokens: [{ text: '<end>', is_final: true }] });
  h.advance(3000);
  assert.equal(h.dispatched.length, 1);
  assert.equal(h.dispatched[0]?.lane, 'th');
  assert.equal(h.dispatched[0]?.turn.text, 'สวัสดีครับนะ');
  assert.equal(h.dispatched[0]?.turn.speaker, '1');

  // Confirmed 2-token switch splits Speaker 1 vs Speaker 2 cleanly on the Thai lane.
  h.router.pushMessage({
    tokens: [
      { text: 'สวัสดี', is_final: true, language: 'th', speaker: '1', start_ms: 2000, end_ms: 2400 },
    ],
  });
  h.router.pushMessage({
    tokens: [
      { text: 'ครับ', is_final: true, language: 'th', speaker: '2', start_ms: 2400, end_ms: 2700 },
    ],
  });
  h.router.pushMessage({
    tokens: [
      { text: 'ค่ะ', is_final: true, language: 'th', speaker: '2', start_ms: 2700, end_ms: 3000 },
    ],
  });
  h.router.pushMessage({ tokens: [{ text: '<end>', is_final: true }] });
  h.advance(3000);
  assert.equal(h.dispatched.length, 3);
  assert.equal(h.dispatched[1]?.lane, 'th');
  assert.equal(h.dispatched[1]?.turn.text, 'สวัสดี');
  assert.equal(h.dispatched[1]?.turn.reason, 'speaker_change');
  assert.equal(h.dispatched[1]?.turn.speaker, '1');
  assert.equal(h.dispatched[2]?.lane, 'th');
  assert.equal(h.dispatched[2]?.turn.text, 'ครับค่ะ');
  assert.equal(h.dispatched[2]?.turn.speaker, '2');
  assert.notEqual(h.dispatched[1]?.turnId, h.dispatched[2]?.turnId);
  assert.ok(
    h.dispatched[2]?.turn.tokens?.every((t) => t.speaker === '2'),
    'Speaker 2 completed turn must contain only Speaker 2 tokens'
  );

  // Acoustic pause gap >= 350ms splits Thai speaker change immediately on first token.
  h.router.pushMessage({
    tokens: [
      { text: 'สวัสดี', is_final: true, language: 'th', speaker: '1', start_ms: 4000, end_ms: 4400 },
    ],
  });
  h.router.pushMessage({
    tokens: [
      { text: 'ครับ', is_final: true, language: 'th', speaker: '2', start_ms: 4800, end_ms: 5100 },
    ],
  });
  h.router.pushMessage({ tokens: [{ text: '<end>', is_final: true }] });
  h.advance(3000);
  assert.equal(h.dispatched.length, 5);
  assert.equal(h.dispatched[3]?.turn.text, 'สวัสดี');
  assert.equal(h.dispatched[3]?.turn.reason, 'speaker_change');
  assert.equal(h.dispatched[3]?.turn.speaker, '1');
  assert.equal(h.dispatched[4]?.turn.text, 'ครับ');
  assert.equal(h.dispatched[4]?.turn.speaker, '2');
  assert.equal(
    inputs.find((i) => i.text === 'ครับ' && i.speakerId === '2')?.speakerId,
    '2'
  );
  h.router.dispose();
});

test('SonioxLanguageLaneRouter gatheringMode preserves Thai minSpeakerChangeTokens across updateDevConfig toggles', () => {
  const h = createRouterHarness({
    direction: 'auto',
    partnerLang: 'et',
    gatheringMode: true,
    splitOnSpeakerChange: false,
  });
  h.router.updateDevConfig({
    splitOnSpeakerChange: true,
    splitOnSpeakerChangeAllLanes: true,
  });

  // Single-token flicker reverts: no split.
  h.router.pushMessage({
    tokens: [
      { text: 'สวัสดี', is_final: true, language: 'th', speaker: '1', start_ms: 0, end_ms: 400 },
      { text: 'ครับ', is_final: true, language: 'th', speaker: '2', start_ms: 400, end_ms: 700 },
      { text: 'นะ', is_final: true, language: 'th', speaker: '1', start_ms: 700, end_ms: 900 },
      { text: '<end>', is_final: true },
    ],
  });
  h.advance(3000);
  assert.equal(h.dispatched.length, 1);
  assert.equal(h.dispatched[0]?.turn.text, 'สวัสดีครับนะ');

  // Toggle off then back on; confirmed 2-token switch still splits.
  h.router.updateDevConfig({ splitOnSpeakerChange: false });
  h.router.updateDevConfig({
    splitOnSpeakerChange: true,
    splitOnSpeakerChangeAllLanes: true,
  });
  h.router.pushMessage({
    tokens: [
      { text: 'สวัสดี', is_final: true, language: 'th', speaker: '1', start_ms: 2000, end_ms: 2400 },
      { text: 'ครับ', is_final: true, language: 'th', speaker: '2', start_ms: 2400, end_ms: 2700 },
      { text: 'ค่ะ', is_final: true, language: 'th', speaker: '2', start_ms: 2700, end_ms: 3000 },
      { text: '<end>', is_final: true },
    ],
  });
  h.advance(3000);
  assert.equal(h.dispatched.length, 3);
  assert.deepEqual(
    h.dispatched.slice(1).map((d) => d.turn.text),
    ['สวัสดี', 'ครับค่ะ']
  );
  h.router.dispose();
});

test('SonioxLanguageLaneRouter gatheringMode caps coalescer maxTotalHoldMs at 2500ms', () => {
  const h = createRouterHarness({
    direction: 'auto',
    partnerLang: 'et',
    gatheringMode: true,
  });

  // "Ma tahan" enters a coalescer hold (450ms bilingual grace) at t=1000.
  h.router.pushMessage({
    tokens: [
      { text: 'Ma tahan', is_final: true, language: 'et', speaker: '1' },
      { text: '<end>', is_final: true },
    ],
  });
  assert.equal(h.dispatched.length, 0);

  // Continuations extend the hold timer but must flush at t=1000+2500=3500.
  h.advance(300);
  h.router.pushMessage({
    tokens: [{ text: 'kohvi', is_final: true, language: 'et', speaker: '1' }],
  });
  h.advance(1500);
  h.router.pushMessage({
    tokens: [{ text: ' palun', is_final: true, language: 'et', speaker: '1' }],
  });
  h.advance(699);
  assert.equal(h.dispatched.length, 0, 'Hold must still be pending before 2500ms cap');
  h.advance(1);
  assert.equal(h.dispatched.length, 1, 'Gathering maxTotalHoldMs=2500 must flush at 3500ms');
  assert.equal(h.dispatched[0]?.turn.text, 'Ma tahan kohvi palun');
  h.router.dispose();
});

test('SonioxLanguageLaneRouter reports onLaneIdle after provisional retraction, passes lane ids to empty/discard callbacks, and wires onLaneIdle/onTurnDiscarded', () => {
  let nowMs = 1000;
  let nextTimerId = 1;
  const timers = new Map<number, { fireAt: number; fn: () => void }>();
  const idleLanes: SonioxLaneId[] = [];
  const emptyCompleted: Array<{ turnId: number; lane?: SonioxLaneId }> = [];
  const discarded: Array<{ turnId: number; lane: SonioxLaneId }> = [];
  const provisionals: Array<{ text: string; turnId: number; lane?: SonioxLaneId }> = [];
  const router = new SonioxLanguageLaneRouter({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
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
      onInputTranscript: () => {},
      onProvisionalTranscript: (text, turnId, lane) =>
        provisionals.push({ text, turnId, lane }),
      onDispatchTurn: () => {},
      onEmptyTurnComplete: (turnId, lane) =>
        emptyCompleted.push({ turnId, lane }),
      onTurnDiscarded: (turnId, lane) => discarded.push({ turnId, lane }),
      onLaneIdle: (lane) => idleLanes.push(lane),
    },
  });
  try {
    router.pushMessage({
      tokens: [{ text: 'Hel', is_final: false, language: 'en' }],
    });
    assert.deepEqual(provisionals.at(-1), {
      text: 'Hel',
      turnId: 1,
      lane: 'partner',
    });
    idleLanes.length = 0;
    router.pushMessage({ tokens: [] });
    assert.equal(
      idleLanes.includes('partner'),
      true,
      'retracted provisional token must report partner lane idle'
    );
    assert.equal(router.hasPendingText(), false);

    // Stray third-language-only frame leaves both lanes idle without emitting speech.
    idleLanes.length = 0;
    router.pushMessage({
      tokens: [{ text: 'xin chào', is_final: false, language: 'vi' }],
    });
    assert.ok(idleLanes.includes('partner'));
    assert.ok(idleLanes.includes('th'));

    // Discarded coalesced turn notifies onTurnDiscarded with the lane id.
    router.forceFlush(false);
    assert.deepEqual(discarded, [{ turnId: 1, lane: 'partner' }]);

    // Empty completion notifies onEmptyTurnComplete with the lane id.
    router.forceFlush(true);
    assert.equal(emptyCompleted.at(-1)?.lane, 'partner');
  } finally {
    router.dispose();
  }
});

test('lane router stale cross-talk flush settles a lane stuck with a dangling provisional token after 8s', () => {
  const h = createRouterHarness({ onProvisionalTranscript: () => {} });
  h.router.pushMessage({
    tokens: [{ text: 'สวัสดี', is_final: false, language: 'th' }],
  });
  assert.equal(h.router.hasPendingText(), true);
  assert.equal(h.dispatched.length, 0);

  for (let sec = 1; sec <= 8; sec++) {
    h.advance(1000);
    h.router.pushMessage({
      tokens: [
        { text: `partner${sec}`, is_final: false, language: 'en' },
        // Soniox re-sends the still-non-final Thai token while the partner talks.
        { text: 'สวัสดี', is_final: false, language: 'th' },
      ],
    });
    if (sec < 8) {
      assert.equal(
        h.dispatched.length,
        0,
        `th lane must not flush before ${LANE_STALE_CROSS_TALK_FLUSH_MS}ms (sec=${sec})`
      );
    }
  }
  assert.equal(h.dispatched.length, 1);
  assert.equal(h.dispatched[0]?.lane, 'th');
  assert.equal(h.dispatched[0]?.turn.text, 'สวัสดี');
  h.router.dispose();

  const hMixed = createRouterHarness({ onProvisionalTranscript: () => {} });
  hMixed.router.pushMessage({
    tokens: [
      { text: 'ไปกินข้าว', is_final: true, language: 'th' },
      { text: 'กัน', is_final: false, language: 'th' },
    ],
  });
  assert.equal(hMixed.dispatched.length, 0);
  for (let sec = 1; sec <= 8; sec++) {
    hMixed.advance(1000);
    hMixed.router.pushMessage({
      tokens: [
        { text: `hello partner ${sec}`, is_final: false, language: 'en' },
        { text: 'กัน', is_final: false, language: 'th' },
      ],
    });
    if (sec < 8) {
      assert.equal(hMixed.dispatched.length, 0);
    }
  }
  assert.equal(hMixed.dispatched.length, 1);
  assert.equal(hMixed.dispatched[0]?.lane, 'th');
  assert.equal(hMixed.dispatched[0]?.turn.text, 'ไปกินข้าวกัน');
  hMixed.router.dispose();
});

test('Auto Live idle-lane timer expires a dangling provisional turn at 12s and notifies idle', () => {
  const idleLanes: SonioxLaneId[] = [];
  const h = createRouterHarness({
    onProvisionalTranscript: () => {},
    onLaneIdle: (lane) => idleLanes.push(lane),
  });
  h.router.pushMessage({
    tokens: [{ text: 'stray', is_final: false, language: 'en' }],
  });
  assert.equal(h.router.hasPendingText(), true);
  assert.equal(h.pendingTimerCount(), 1);
  idleLanes.length = 0;

  h.advance(LANE_IDLE_STALE_EXPIRY_MS - 1);
  assert.equal(h.router.hasPendingText(), true);
  assert.equal(h.emptyCompleted.length, 0);
  h.advance(1);
  assert.equal(h.router.hasPendingText(), false);
  assert.deepEqual(h.emptyCompleted, [1]);
  assert.ok(idleLanes.includes('partner'));
  assert.equal(h.pendingTimerCount(), 0);
  h.router.dispose();
});

test('Auto Live pre-append stale-gap check settles a 50s-old provisional turn before new speech gets a fresh turnId and firstAt', () => {
  let nowMs = 1000;
  let nextTimerId = 1;
  const timers = new Map<number, () => void>();
  const provisionals: Array<{
    text: string;
    turnId: number;
    lane?: SonioxLaneId;
  }> = [];
  const inputs: Array<{
    text: string;
    turnId: number;
    lane?: SonioxLaneId;
  }> = [];
  const dispatched: Array<{
    turnId: number;
    text: string;
    lane: SonioxLaneId;
  }> = [];
  const emptyCompleted: number[] = [];
  const echoSinceMs: number[] = [];
  const echoGuard: EchoGuard = {
    isEchoRisk: () => false,
    echoScore: () => 0,
    shouldDropAsEcho: (_lane, _text, sinceMs) => {
      echoSinceMs.push(sinceMs);
      return false;
    },
  };
  const router = new SonioxLanguageLaneRouter({
    direction: 'auto',
    partnerLang: 'en',
    turnMode: 'auto',
    now: () => nowMs,
    setTimer: (fn) => {
      const id = nextTimerId++;
      timers.set(id, fn);
      return id;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
    echoGuard,
    callbacks: {
      onInputTranscript: (text, turnId, lane) =>
        inputs.push({ text, turnId, lane }),
      onProvisionalTranscript: (text, turnId, lane) =>
        provisionals.push({ text, turnId, lane }),
      onDispatchTurn: (turn, turnId, lane) =>
        dispatched.push({ turnId, text: turn.text, lane }),
      onEmptyTurnComplete: (turnId) => emptyCompleted.push(turnId),
    },
  });
  try {
    router.pushMessage({
      tokens: [{ text: 'stray', is_final: false, language: 'en' }],
    });
    assert.deepEqual(provisionals.at(-1), {
      text: 'stray',
      turnId: 1,
      lane: 'partner',
    });

    // Simulate 50s of silence without the scheduled idle timer firing.
    nowMs = 1000 + 50_000;
    router.pushMessage({
      tokens: [
        { text: 'Hello', is_final: true, language: 'en' },
        { text: '<end>', is_final: true },
      ],
    });

    // The old provisional turn is settled first, then new speech gets a brand-new turn.
    assert.deepEqual(emptyCompleted, [1]);
    assert.deepEqual(
      inputs.find((entry) => entry.text === 'Hello'),
      { text: 'Hello', turnId: 2, lane: 'partner' }
    );
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0]?.turnId, 2);
    assert.equal(dispatched[0]?.text, 'Hello');
    assert.equal(echoSinceMs.at(-1), 51_000);
  } finally {
    router.dispose();
  }
});

test('Manual mode is not prematurely expired by the Auto idle-stale timer', () => {
  const h = createRouterHarness({
    turnMode: 'manual',
    onProvisionalTranscript: () => {},
  });
  h.router.pushMessage({
    tokens: [
      { text: 'Hello', is_final: true, language: 'en' },
      { text: ' there', is_final: false, language: 'en' },
    ],
  });
  assert.equal(h.router.hasPendingText(), true);
  assert.equal(h.pendingTimerCount(), 0);

  h.advance(LANE_IDLE_STALE_EXPIRY_MS * 3);
  assert.equal(h.router.hasPendingText(), true);
  assert.equal(h.dispatched.length, 0);
  assert.equal(h.emptyCompleted.length, 0);

  h.router.markPendingFlush();
  h.router.pushMessage({ tokens: [{ text: '<fin>', is_final: true }] });
  assert.equal(h.dispatched.length, 1);
  assert.equal(h.dispatched[0]?.turn.text, 'Hello there');
  h.router.dispose();
});

test('dispose and abortOnClose clear all idle timers with zero stray callbacks', () => {
  const idleA: SonioxLaneId[] = [];
  const hA = createRouterHarness({
    onProvisionalTranscript: () => {},
    onLaneIdle: (lane) => idleA.push(lane),
  });
  hA.router.pushMessage({
    tokens: [{ text: 'Hel', is_final: false, language: 'en' }],
  });
  assert.ok(hA.pendingTimerCount() > 0);
  hA.router.dispose();
  assert.equal(hA.pendingTimerCount(), 0);
  const idleBeforeA = idleA.length;
  const emptyBeforeA = hA.emptyCompleted.length;
  const dispatchedBeforeA = hA.dispatched.length;
  hA.advance(LANE_IDLE_STALE_EXPIRY_MS * 2);
  assert.equal(hA.pendingTimerCount(), 0);
  assert.equal(idleA.length, idleBeforeA);
  assert.equal(hA.emptyCompleted.length, emptyBeforeA);
  assert.equal(hA.dispatched.length, dispatchedBeforeA);

  const idleB: SonioxLaneId[] = [];
  const hB = createRouterHarness({
    onProvisionalTranscript: () => {},
    onLaneIdle: (lane) => idleB.push(lane),
  });
  hB.router.pushMessage({
    tokens: [{ text: 'Hel', is_final: false, language: 'en' }],
  });
  assert.ok(hB.pendingTimerCount() > 0);
  hB.router.abortOnClose();
  assert.equal(hB.pendingTimerCount(), 0);
  // abortOnClose synchronously settles the open turn; no callbacks may fire afterwards.
  const idleBeforeB = idleB.length;
  const emptyBeforeB = hB.emptyCompleted.length;
  const transcriptsBeforeB = hB.transcripts.length;
  hB.advance(LANE_IDLE_STALE_EXPIRY_MS * 2);
  assert.equal(hB.pendingTimerCount(), 0);
  assert.equal(idleB.length, idleBeforeB);
  assert.equal(hB.emptyCompleted.length, emptyBeforeB);
  assert.equal(hB.transcripts.length, transcriptsBeforeB);
});

test('SpokenAudioTurnSequencer evicts a stale current speaker on newer audio and preserves queued turn order', () => {
  let now = 1000;
  const events: string[] = [];
  const seq = new SpokenAudioTurnSequencer(
    {
      emitAudio: (turnId, chunk) => events.push(`a${turnId}:${chunk}`),
      emitComplete: (turnId, empty) =>
        events.push(
          `c${turnId}${empty === undefined ? '' : empty ? ':empty' : ':full'}`
        ),
    },
    { now: () => now, maxCurrentSilentMs: 1000 }
  );

  seq.pushAudio(1, 'one');
  now = 1500;
  seq.pushAudio(2, 'two-a');
  now = 1999;
  seq.pushAudio(3, 'three');
  assert.deepEqual(events, ['a1:one']);
  assert.equal(seq.speakingTurnId, 1);

  // Exactly at the silence threshold, a new chunk for turn 3 evicts stale turn 1,
  // advances queued turn 2 in order, and then buffers/emits turn 3 audio normally.
  now = 2000;
  seq.pushAudio(3, 'three-b');
  assert.deepEqual(events, ['a1:one', 'c1:full', 'a2:two-a']);
  assert.equal(seq.speakingTurnId, 2);

  seq.complete(2, false);
  assert.deepEqual(events, [
    'a1:one',
    'c1:full',
    'a2:two-a',
    'c2:full',
    'a3:three',
    'a3:three-b',
  ]);
  assert.equal(seq.speakingTurnId, 3);
  seq.complete(3, false);
  assert.equal(events.at(-1), 'c3:full');

  // Late audio for the evicted stale turn is suppressed; its late completion is
  // idempotently ignored because eviction already emitted c1 once.
  seq.pushAudio(1, 'late');
  assert.equal(events.some((event) => event === 'a1:late'), false);
  seq.complete(1, false);
  assert.equal(events.filter((event) => event === 'c1:full').length, 1);
  assert.equal(events.at(-1), 'c3:full');
});

test('SpokenAudioTurnSequencer counts current audio activity toward the default stale threshold and can disable eviction', () => {
  let now = 0;
  const events: string[] = [];
  const seq = new SpokenAudioTurnSequencer(
    {
      emitAudio: (turnId, chunk) => events.push(`a${turnId}:${chunk}`),
      emitComplete: (turnId, empty) =>
        events.push(
          `c${turnId}${empty === undefined ? '' : empty ? ':empty' : ':full'}`
        ),
    },
    { now: () => now }
  );
  seq.pushAudio(1, 'a');
  now = 10_000;
  seq.pushAudio(1, 'b');
  now = 24_999;
  seq.pushAudio(2, 'c');
  // Turn 1 emitted audio at t=10s, so default 15s threshold has not elapsed yet.
  assert.deepEqual(events, ['a1:a', 'a1:b']);
  assert.equal(seq.speakingTurnId, 1);

  now = 25_000;
  seq.pushAudio(2, 'd');
  assert.deepEqual(events, ['a1:a', 'a1:b', 'c1:full', 'a2:c', 'a2:d']);

  let disabledNow = 0;
  const disabledEvents: string[] = [];
  const disabled = new SpokenAudioTurnSequencer(
    {
      emitAudio: (turnId, chunk) => disabledEvents.push(`a${turnId}:${chunk}`),
      emitComplete: (turnId, empty) =>
        disabledEvents.push(
          `c${turnId}${empty === undefined ? '' : empty ? ':empty' : ':full'}`
        ),
    },
    { now: () => disabledNow, maxCurrentSilentMs: 0 }
  );
  disabled.pushAudio(1, 'x');
  disabledNow = 60_000;
  disabled.pushAudio(2, 'y');
  assert.deepEqual(disabledEvents, ['a1:x']);
  assert.equal(disabled.speakingTurnId, 1);
  disabled.complete(1, false);
  assert.deepEqual(disabledEvents, ['a1:x', 'c1:full', 'a2:y']);
});

test('lane router stray-noise-only frames preserve active provisional captions in both lane and single-lane modes', () => {
  const h = createDuplexProbeRouter();
  h.router.pushMessage({
    tokens: [
      { text: 'Hello', is_final: false, language: 'en' },
      { text: 'สวัสดี', is_final: false, language: 'th' },
    ],
  });
  assert.equal(h.router.hasPendingText(), true);
  h.activities.length = 0;
  h.router.pushMessage({
    tokens: [
      { text: 'xin chào', is_final: true, language: 'vi' },
      { text: 'Gracias', is_final: false, language: 'es' },
    ],
  });
  assert.deepEqual(h.strayNoiseCounts, [2]);
  assert.equal(
    h.router.hasPendingText(),
    true,
    'stray third-language noise frame must not clear active provisional captions'
  );
  assert.deepEqual(h.inputs, []);
  assert.deepEqual(h.dispatched, []);
  assert.deepEqual(h.activities, []);
  // Explicit empty retraction still clears provisional text.
  h.router.pushMessage({ tokens: [] });
  assert.equal(h.router.hasPendingText(), false);

  const single = createDuplexProbeRouter({
    direction: 'en-to-th',
    turnMode: 'manual',
  });
  single.router.pushMessage({
    tokens: [{ text: 'Hel', is_final: false, language: 'en' }],
  });
  const provisionalsBefore = single.provisionals.length;
  single.router.pushMessage({
    tokens: [{ text: 'xin chào', is_final: true, language: 'vi' }],
  });
  assert.equal(single.router.hasPendingText(), true);
  assert.equal(single.provisionals.length, provisionalsBefore);
  assert.deepEqual(single.strayNoiseCounts, [1]);
  single.router.pushMessage({ tokens: [] });
  assert.equal(single.router.hasPendingText(), false);
});

test('Auto Live idle-lane expiry preserves lane languages and attaches provisional_timeout meta', () => {
  const partnerProbe = createDuplexProbeRouter();
  partnerProbe.router.pushMessage({
    tokens: [{ text: 'Hel', is_final: false, language: 'en' }],
  });
  partnerProbe.advance(LANE_IDLE_STALE_EXPIRY_MS);
  assert.deepEqual(partnerProbe.emptyCompleted, [1]);
  assert.deepEqual(partnerProbe.emptyMeta.at(-1), {
    turnId: 1,
    lane: 'partner',
    meta: {
      dropReason: 'provisional_timeout',
      sourceLang: 'en',
      targetLang: 'th',
    },
  });

  const thProbe = createDuplexProbeRouter();
  thProbe.router.pushMessage({
    tokens: [{ text: 'สวัสดี', is_final: false, language: 'th' }],
  });
  thProbe.advance(LANE_IDLE_STALE_EXPIRY_MS);
  assert.deepEqual(thProbe.emptyCompleted, [1]);
  assert.deepEqual(thProbe.emptyMeta.at(-1), {
    turnId: 1,
    lane: 'th',
    meta: {
      dropReason: 'provisional_timeout',
      sourceLang: 'th',
      targetLang: 'en',
    },
  });
});

test('SpokenAudioTurnSequencer timer evicts a stale wedged current turn and emits complete idempotently', async () => {
  const events: string[] = [];
  const seq = new SpokenAudioTurnSequencer(
    {
      emitAudio: (turnId, chunk) => events.push(`a${turnId}:${chunk}`),
      emitComplete: (turnId, empty) =>
        events.push(
          `c${turnId}${empty === undefined ? '' : empty ? ':empty' : ':full'}`
        ),
    },
    { maxCurrentSilentMs: 40 }
  );
  seq.pushAudio(1, 'one');
  seq.pushAudio(2, 'two');
  assert.deepEqual(events, ['a1:one']);
  const deadline = Date.now() + 1_000;
  while (
    Date.now() < deadline &&
    !(events.includes('c1:full') && seq.speakingTurnId === 2)
  ) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(events.includes('c1:full'), 'wedged head turn evicted by bounded timer');
  assert.equal(seq.speakingTurnId, 2);
  assert.deepEqual(events, ['a1:one', 'c1:full', 'a2:two']);
  seq.complete(2, false);
  seq.complete(2, true);
  seq.complete(1, false);
  assert.deepEqual(events, ['a1:one', 'c1:full', 'a2:two', 'c2:full']);
  seq.pushAudio(1, 'late');
  assert.equal(events.some((event) => event === 'a1:late'), false);
});
