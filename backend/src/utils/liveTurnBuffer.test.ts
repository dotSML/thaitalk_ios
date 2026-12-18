import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LiveTurnBuffer,
  pushTurnAudioChunk,
  takeTurnAudioChunks,
} from './liveTurnBuffer.ts';

test('LiveTurnBuffer isolates interleaved Turn 1 and Turn 2 without cross-turn pollution', () => {
  const buf = new LiveTurnBuffer();

  // Turn 1 finishes ASR
  buf.appendInput('Are you hungry?', 1, 1000);
  // Turn 2 starts ASR before Turn 1 finishes Gemini translation
  buf.appendInput('หิวมากเลย', 2, 1500);
  // Turn 1 translation arrives
  buf.appendOutput('หิวหรือยังนะ', 1, 1700);

  // Preview prioritizes Turn 1 while it is actively outputting
  const preview1 = buf.getPreview();
  assert.deepEqual(preview1, {
    turnId: 1,
    input: 'Are you hungry?',
    output: 'หิวหรือยังนะ',
  });

  // Completing Turn 1 returns ONLY Turn 1 and leaves Turn 2 intact
  const completed1 = buf.completeTurn(1);
  assert.deepEqual(completed1, {
    input: 'Are you hungry?',
    output: 'หิวหรือยังนะ',
  });

  // Preview immediately shifts to Turn 2
  assert.deepEqual(buf.getPreview(), {
    turnId: 2,
    input: 'หิวมากเลย',
    output: '',
  });

  buf.appendOutput("I'm super hungry!", 2, 2200);
  assert.deepEqual(buf.completeTurn(2), {
    input: 'หิวมากเลย',
    output: "I'm super hungry!",
  });
  assert.equal(buf.getPreview(), null);
});

test('LiveTurnBuffer isolates empty discards and stale input expiry to their own turnId', () => {
  const buf = new LiveTurnBuffer();

  buf.appendInput('noise fragment', 1, 1000);
  buf.appendInput('Real sentence', 2, 1200);

  // Empty completion of Turn 1 must not wipe Turn 2
  buf.discardTurn(1);
  assert.equal(buf.getTurn(1), undefined);
  assert.equal(buf.getTurn(2)?.input, 'Real sentence');

  // Stale expiry removes Turn 2 only when it has no output
  assert.equal(buf.expireStaleInputOnly(2), true);
  assert.equal(buf.getTurn(2), undefined);

  // Stale expiry does NOT remove a turn that already received output
  buf.appendInput('Hello', 3, 2000);
  buf.appendOutput('สวัสดี', 3, 2100);
  assert.equal(buf.expireStaleInputOnly(3), false);
  assert.equal(buf.getTurn(3)?.output, 'สวัสดี');
});

test('LiveTurnBuffer.completeTurnOrDrain recovers turnId 1 when synthetic turnComplete omits turnId while preserving Auto Live isolation', () => {
  const buf = new LiveTurnBuffer();

  // Soniox stores input/output under turnId 1
  buf.appendInput('Hello, how are you?', 1, 1000);
  buf.appendOutput('สวัสดี สบายดีไหม', 1, 1200);

  // Auto Live with explicit mismatched turnId 2 must NOT disturb turnId 1
  assert.deepEqual(buf.completeTurnOrDrain(2, false), { input: '', output: '' });
  assert.equal(buf.getTurn(1)?.input, 'Hello, how are you?');

  // Synthetic turnComplete with omitted turnId (stall/close fallback) drains turnId 1 cleanly
  assert.deepEqual(buf.completeTurnOrDrain(undefined, false), {
    input: 'Hello, how are you?',
    output: 'สวัสดี สบายดีไหม',
  });
  assert.equal(buf.hasAnyContent(), false);

  // Manual single-turn mode with drainWhenMissing=true recovers turnId 1 even if fallback passes 0
  buf.appendInput('Good morning', 1, 2000);
  assert.deepEqual(buf.completeTurnOrDrain(0, true), {
    input: 'Good morning',
    output: '',
  });
  assert.equal(buf.hasAnyContent(), false);
});

test('LiveTurnBuffer.pruneStaleTurns removes abandoned input-only entries without dropping fresh or translated turns', () => {
  const buf = new LiveTurnBuffer();
  buf.appendInput('abandoned turn', 1, 1000);
  buf.appendInput('fresh turn', 2, 24000);
  buf.appendInput('translated turn', 3, 1000);
  buf.appendOutput('แปลแล้ว', 3, 1200);

  const pruned = buf.pruneStaleTurns(30000, 25000);
  assert.equal(pruned, 1);
  assert.equal(buf.getTurn(1), undefined);
  assert.equal(buf.getTurn(2)?.input, 'fresh turn');
  assert.equal(buf.getTurn(3)?.output, 'แปลแล้ว');
});

test('LiveTurnBuffer.getActiveTurns lists every in-flight turn with content', () => {
  const buf = new LiveTurnBuffer();
  buf.appendInput('Hello', 1);
  buf.appendInput('สวัสดี', 2);
  buf.appendInput('   ', 3);
  buf.appendOutput('ไง', 1);
  assert.deepEqual(buf.getActiveTurns(), [
    { turnId: 1, input: 'Hello', output: 'ไง' },
    { turnId: 2, input: 'สวัสดี', output: '' },
  ]);
});

test('per-turn audio chunk helpers keep overlapping turns separate', () => {
  const map = new Map<number, string[]>();
  pushTurnAudioChunk(map, 1, 'a');
  pushTurnAudioChunk(map, 2, 'x');
  pushTurnAudioChunk(map, 1, 'b');
  assert.deepEqual(takeTurnAudioChunks(map, 1), ['a', 'b']);
  assert.deepEqual(takeTurnAudioChunks(map, 1), []);
  pushTurnAudioChunk(map, 3, 'y');
  assert.deepEqual(takeTurnAudioChunks(map), ['x', 'y']);
  assert.equal(map.size, 0);
});

test('LiveTurnBuffer.touchTurn preserves actively retrying turns across pruneStaleTurns and retains server sourceLang/targetLang', () => {
  const buf = new LiveTurnBuffer();
  buf.appendInput('ดู Netflix', 1, 1000, { sourceLang: 'th', targetLang: 'en' });

  // Server emits turnProgress at t=18000 -> refreshes updatedAt so t=28000 prune does NOT drop it
  buf.touchTurn(1, 18000);
  assert.equal(buf.pruneStaleTurns(28000, 25000), 0);
  assert.equal(buf.getPreview()?.sourceLang, 'th');
  assert.equal(buf.getPreview()?.targetLang, 'en');

  buf.appendOutput('Watch Netflix', 1, 29000, { sourceLang: 'th', targetLang: 'en' });
  assert.deepEqual(buf.completeTurnOrDrain(1, false), {
    input: 'ดู Netflix',
    output: 'Watch Netflix',
    sourceLang: 'th',
    targetLang: 'en',
  });
});

test('LiveTurnBuffer.pruneStaleTurnIds returns evicted IDs, interruptTurn ignores NaN, and pushTurnAudioChunk bounds map size', () => {
  const buf = new LiveTurnBuffer();
  buf.appendInput('old-1', 10, 1000);
  buf.appendInput('old-2', 11, 2000);
  buf.appendInput('fresh', 12, 29000);

  // NaN turnId does not disturb valid turn 10
  buf.interruptTurn(Number.NaN, true);
  assert.equal(buf.getTurn(10)?.input, 'old-1');

  const prunedIds = buf.pruneStaleTurnIds(30000, 25000);
  assert.deepEqual(prunedIds, [10, 11]);
  assert.equal(buf.getTurn(12)?.input, 'fresh');

  const audioMap = new Map<number, string[]>();
  for (let i = 1; i <= 12; i++) {
    pushTurnAudioChunk(audioMap, i, `chunk-${i}`);
  }
  assert.equal(audioMap.size, 8);
  assert.equal(audioMap.has(1), false);
  assert.equal(audioMap.has(12), true);

  // Very long turns are also bounded by decoded byte size, keeping the newest audio.
  const bigChunk = 'A'.repeat(1_000_000);
  const bigMap = new Map<number, string[]>();
  for (let i = 0; i < 4; i++) {
    pushTurnAudioChunk(bigMap, 1, bigChunk);
  }
  const kept = bigMap.get(1) ?? [];
  assert.ok(kept.length < 4, 'expected byte cap to evict oldest chunks');
  assert.ok(kept.length >= 1);
  assert.equal(kept.every((c) => c === bigChunk), true);
});

test('LiveTurnBuffer setProvisionalInput preserves committed prefix, appendInput clears stale provisional, and setInputMetadata flows through completion', () => {
  const buf = new LiveTurnBuffer();

  // Provisional-only turn appears in preview & active turns
  buf.setProvisionalInput(1, 'It costs five', { sourceLang: 'en', targetLang: 'th' }, 1000);
  assert.equal(buf.hasAnyContent(), true);
  assert.equal(buf.hasPendingInputOnly(1), true);
  assert.deepEqual(buf.getPreview(), {
    turnId: 1,
    input: '',
    provisionalInput: 'It costs five',
    output: '',
    sourceLang: 'en',
    targetLang: 'th',
  });

  // Final delta locks committed prefix and clears stale provisional text
  buf.appendInput('It costs ', 1, 1100);
  assert.equal(buf.getTurn(1)?.input, 'It costs ');
  assert.equal(buf.getTurn(1)?.provisionalInput, undefined);

  // Trailing provisional update replaces ONLY provisionalInput without mutating committed input
  buf.setProvisionalInput(1, '500 baht', undefined, 1200);
  assert.equal(buf.getTurn(1)?.input, 'It costs ');
  assert.equal(buf.getTurn(1)?.provisionalInput, '500 baht');

  buf.setProvisionalInput(1, '550 baht', undefined, 1250);
  assert.equal(buf.getTurn(1)?.input, 'It costs ');
  assert.equal(buf.getTurn(1)?.provisionalInput, '550 baht');

  // Committing final tail clears provisionalInput; attaching metadata preserves through completeTurn
  buf.appendInput('550 baht', 1, 1300);
  const spans = [
    { start: 9, end: 12, text: '550', confidence: 0.61, isEntityOrNumber: true },
  ];
  buf.setInputMetadata(
    1,
    { avgConfidence: 0.78, uncertainSpans: spans, speakingRateWpm: 165 },
    1310
  );
  buf.appendOutput('ราคา 550 บาท', 1, 1500);

  const preview = buf.getPreview();
  assert.equal(preview?.avgConfidence, 0.78);
  assert.deepEqual(preview?.uncertainSpans, spans);
  assert.equal(preview?.speakingRateWpm, 165);

  const completed = buf.completeTurn(1);
  assert.deepEqual(completed, {
    input: 'It costs 550 baht',
    output: 'ราคา 550 บาท',
    sourceLang: 'en',
    targetLang: 'th',
    avgConfidence: 0.78,
    uncertainSpans: spans,
    speakingRateWpm: 165,
  });
});

test('LiveTurnBuffer preserves Gathering Mode speaker metadata across preview, active turns, completeTurn, and completeTurnOrDrain', () => {
  const buf = new LiveTurnBuffer();
  buf.appendInput('Tere kõigile!', 5, 1000, { sourceLang: 'et', targetLang: 'th' });
  buf.setInputMetadata(
    5,
    {
      speakerId: '2',
      speakerLabel: 'Marko',
      speakerColorIndex: 1,
      speakerVoiceStatus: 'cloning',
    },
    1050
  );

  const preview = buf.getPreview();
  assert.deepEqual(preview, {
    turnId: 5,
    input: 'Tere kõigile!',
    output: '',
    sourceLang: 'et',
    targetLang: 'th',
    speakerId: '2',
    speakerLabel: 'Marko',
    speakerColorIndex: 1,
    speakerVoiceStatus: 'cloning',
  });

  const active = buf.getActiveTurns();
  assert.equal(active.length, 1);
  assert.equal(active[0]?.speakerId, '2');
  assert.equal(active[0]?.speakerLabel, 'Marko');
  assert.equal(active[0]?.speakerColorIndex, 1);
  assert.equal(active[0]?.speakerVoiceStatus, 'cloning');

  // Update voice status mid-turn and drain via completeTurnOrDrain
  buf.setInputMetadata(5, { speakerVoiceStatus: 'cloned' }, 1100);
  buf.appendOutput('สวัสดีทุกคนครับ', 5, 1200);

  const drained = buf.completeTurnOrDrain(undefined, false);
  assert.deepEqual(drained, {
    input: 'Tere kõigile!',
    output: 'สวัสดีทุกคนครับ',
    sourceLang: 'et',
    targetLang: 'th',
    speakerId: '2',
    speakerLabel: 'Marko',
    speakerColorIndex: 1,
    speakerVoiceStatus: 'cloned',
  });

  // Also verify direct completeTurn preserves speaker metadata
  buf.appendInput('Hello', 6, 2000, { sourceLang: 'en', targetLang: 'th' });
  buf.setInputMetadata(
    6,
    {
      speakerId: '1',
      speakerLabel: 'Speaker 1',
      speakerColorIndex: 0,
      speakerVoiceStatus: 'preset',
    },
    2010
  );
  assert.deepEqual(buf.completeTurn(6), {
    input: 'Hello',
    output: '',
    sourceLang: 'en',
    targetLang: 'th',
    speakerId: '1',
    speakerLabel: 'Speaker 1',
    speakerColorIndex: 0,
    speakerVoiceStatus: 'preset',
  });
});
