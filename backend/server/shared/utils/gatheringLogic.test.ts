import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GATHERING_CLONE_MAX_AUDIO_MS,
  GATHERING_CLONE_MIN_SPEECH_MS,
  GATHERING_GEMINI_FEMALE_VOICES,
  GATHERING_GEMINI_MALE_VOICES,
  GATHERING_GEMINI_NEUTRAL_VOICES,
  GATHERING_MAX_CLONED_SPEAKERS,
  GATHERING_SONIOX_FEMALE_VOICES,
  GATHERING_SONIOX_MALE_VOICES,
  GATHERING_SONIOX_NEUTRAL_VOICES,
  FaceToFaceVoiceCloneTracker,
  GatheringSpeakerRegistry,
  SpeakerPcmRingBuffer,
  estimateSpeakerPitchHz,
  inferGenderFromPitchHz,
} from './gatheringLogic.ts';

function synthVoicedPcm16(
  freqHz: number,
  durationMs: number,
  sampleRate = 16000,
  amplitude = 0.35
): Buffer {
  const numSamples = Math.round((durationMs / 1000) * sampleRate);
  const buf = Buffer.alloc(numSamples * 2);
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    // Realistic voiced glottal waveform: fundamental + 2nd + 3rd harmonics
    const raw =
      0.65 * Math.sin(2 * Math.PI * freqHz * t) +
      0.25 * Math.sin(2 * Math.PI * 2 * freqHz * t) +
      0.1 * Math.sin(2 * Math.PI * 3 * freqHz * t);
    const val = Math.max(-1, Math.min(1, raw * amplitude));
    buf.writeInt16LE(Math.round(val * 32767), i * 2);
  }
  return buf;
}

function synthWhiteNoisePcm16(
  durationMs: number,
  sampleRate = 16000,
  amplitude = 0.15
): Buffer {
  const numSamples = Math.round((durationMs / 1000) * sampleRate);
  const buf = Buffer.alloc(numSamples * 2);
  // Deterministic PRNG (LCG) for repeatable tests
  let seed = 123456789;
  for (let i = 0; i < numSamples; i++) {
    seed = (1664525 * seed + 1013904223) >>> 0;
    const norm = (seed / 0xffffffff) * 2 - 1;
    buf.writeInt16LE(Math.round(norm * amplitude * 32767), i * 2);
  }
  return buf;
}

test('estimateSpeakerPitchHz accurately tracks male, neutral, and female voiced F0 at 16kHz and 8kHz and returns null for silence/noise/short audio', () => {
  // 16 kHz voiced male (~115 Hz), neutral (~170 Hz), female (~225 Hz)
  const male16k = estimateSpeakerPitchHz(synthVoicedPcm16(115, 250, 16000), 16000);
  assert.ok(male16k !== null && Math.abs(male16k - 115) < 3, `Expected ~115Hz, got ${male16k}`);

  const neutral16k = estimateSpeakerPitchHz(synthVoicedPcm16(170, 250, 16000), 16000);
  assert.ok(
    neutral16k !== null && Math.abs(neutral16k - 170) < 3,
    `Expected ~170Hz, got ${neutral16k}`
  );

  const female16k = estimateSpeakerPitchHz(synthVoicedPcm16(225, 250, 16000), 16000);
  assert.ok(
    female16k !== null && Math.abs(female16k - 225) < 4,
    `Expected ~225Hz, got ${female16k}`
  );

  // 8 kHz narrowband Bluetooth audio works cleanly too
  const male8k = estimateSpeakerPitchHz(synthVoicedPcm16(120, 250, 8000), 8000);
  assert.ok(male8k !== null && Math.abs(male8k - 120) < 3, `Expected ~120Hz @8k, got ${male8k}`);

  const female8k = estimateSpeakerPitchHz(synthVoicedPcm16(215, 250, 8000), 8000);
  assert.ok(
    female8k !== null && Math.abs(female8k - 215) < 4,
    `Expected ~215Hz @8k, got ${female8k}`
  );

  // Works with Uint8Array slice with non-zero byteOffset
  const padded = Buffer.concat([Buffer.alloc(14), synthVoicedPcm16(130, 180, 16000)]);
  const sub = new Uint8Array(padded.buffer, padded.byteOffset + 14, padded.byteLength - 14);
  const subPitch = estimateSpeakerPitchHz(sub, 16000);
  assert.ok(subPitch !== null && Math.abs(subPitch - 130) < 3, `Expected ~130Hz, got ${subPitch}`);

  // Silence, ultra-quiet (< 0.012 RMS), white noise, and too-short buffers return null
  assert.equal(estimateSpeakerPitchHz(Buffer.alloc(3200), 16000), null);
  assert.equal(estimateSpeakerPitchHz(synthVoicedPcm16(120, 200, 16000, 0.004), 16000), null);
  assert.equal(estimateSpeakerPitchHz(synthWhiteNoisePcm16(300, 16000), 16000), null);
  assert.equal(estimateSpeakerPitchHz(synthVoicedPcm16(120, 10, 16000), 16000), null);
});

test('inferGenderFromPitchHz applies exact pitch thresholds', () => {
  assert.equal(inferGenderFromPitchHz(null), 'neutral');
  assert.equal(inferGenderFromPitchHz(110), 'male');
  assert.equal(inferGenderFromPitchHz(161.9), 'male');
  assert.equal(inferGenderFromPitchHz(162), 'neutral');
  assert.equal(inferGenderFromPitchHz(170), 'neutral');
  assert.equal(inferGenderFromPitchHz(177.9), 'neutral');
  assert.equal(inferGenderFromPitchHz(178), 'female');
  assert.equal(inferGenderFromPitchHz(230), 'female');
});

test('SpeakerPcmRingBuffer tracks totalAudioMs, excludes playbackActive chunks, and bounds memory at maxDurationMs', () => {
  const ring = new SpeakerPcmRingBuffer({ maxDurationMs: 2000, sampleRate: 16000 });
  const c1 = Buffer.alloc(16000, 1); // 500 ms (bytes filled with 1)
  const c2 = Buffer.alloc(16000, 2); // 500 ms (playback active -> excluded)
  const c3 = Buffer.alloc(16000, 3); // 500 ms (bytes filled with 3)

  ring.pushPcm(c1, { playbackActive: false }); // 0..500
  ring.pushPcm(c2, { playbackActive: true }); // 500..1000
  ring.pushPcm(c3, { playbackActive: false }); // 1000..1500
  assert.equal(ring.totalAudioMs, 1500);

  // Extracting 250..1250 returns 250ms of c1 + 250ms of c3 = 500ms clean PCM (skipping c2!)
  const extracted = ring.extractCleanRange(250, 1250);
  assert.equal(extracted.durationMs, 500);
  assert.equal(extracted.pcm.byteLength, 16000);
  assert.equal(extracted.pcm[0], 1);
  assert.equal(extracted.pcm[8000], 3);

  // Push another 1500ms -> totalAudioMs = 3000ms, window keeps [1000..3000], pruning [0..1000]
  const c4 = Buffer.alloc(48000, 4); // 1500 ms
  ring.pushPcm(c4, { playbackActive: false });
  assert.equal(ring.totalAudioMs, 3000);

  const prunedExtract = ring.extractCleanRange(0, 1000);
  assert.equal(prunedExtract.durationMs, 0);
  assert.equal(prunedExtract.pcm.byteLength, 0);

  const retainedExtract = ring.extractCleanRange(1000, 3000);
  assert.equal(retainedExtract.durationMs, 2000);
  assert.equal(retainedExtract.pcm[0], 3);
  assert.equal(retainedExtract.pcm[16000], 4);

  // 8 kHz sample rate support
  const ring8k = new SpeakerPcmRingBuffer({ maxDurationMs: 1000, sampleRate: 8000 });
  ring8k.pushPcm(Buffer.alloc(8000, 7)); // 500ms @ 8kHz
  assert.equal(ring8k.totalAudioMs, 500);
  assert.equal(ring8k.extractCleanRange(0, 500).durationMs, 500);
});

test('GatheringSpeakerRegistry assigns distinct voices, refines gender from pitch, respects manual overrides, accumulates enrollment PCM, and enforces clone caps', () => {
  let clock = 10_000;
  const reg = new GatheringSpeakerRegistry({ now: () => clock });

  // Verified exported pools & constants
  assert.equal(GATHERING_GEMINI_MALE_VOICES.length, 6);
  assert.equal(GATHERING_GEMINI_FEMALE_VOICES.length, 6);
  assert.equal(GATHERING_GEMINI_NEUTRAL_VOICES.length, 6);
  assert.equal(GATHERING_SONIOX_MALE_VOICES.length, 6);
  assert.equal(GATHERING_SONIOX_FEMALE_VOICES.length, 6);
  assert.equal(GATHERING_SONIOX_NEUTRAL_VOICES.length, 6);
  assert.deepEqual([...GATHERING_SONIOX_MALE_VOICES], [
    'Adrian',
    'Logan',
    'Reid',
    'Bryce',
    'Shane',
    'Nathan',
  ]);
  assert.deepEqual([...GATHERING_SONIOX_FEMALE_VOICES], [
    'Grace',
    'Brooke',
    'Hazel',
    'Iris',
    'Nora',
    'Juliet',
  ]);
  assert.equal(GATHERING_CLONE_MIN_SPEECH_MS, 4500);
  assert.equal(GATHERING_CLONE_MAX_AUDIO_MS, 12000);
  assert.equal(GATHERING_MAX_CLONED_SPEAKERS, 6);

  // 1. ensureSpeaker assigns Speaker N, colorIndex (n-1)%6, and distinct initial voices
  const s1 = reg.ensureSpeaker('1');
  const s2 = reg.ensureSpeaker('2');
  assert.equal(s1.label, 'Speaker 1');
  assert.equal(s1.colorIndex, 0);
  assert.equal(s2.label, 'Speaker 2');
  assert.equal(s2.colorIndex, 1);
  assert.notEqual(s1.geminiVoiceName, s2.geminiVoiceName);
  assert.notEqual(s1.sonioxVoiceName, s2.sonioxVoiceName);

  // 2. recordSpeakerSpeech refines pitch + gender and selects matching pool voices
  const maleChunk1 = synthVoicedPcm16(115, 2500, 16000);
  const r1 = reg.recordSpeakerSpeech('1', maleChunk1, 16000);
  assert.equal(r1.changed, true);
  assert.equal(r1.profile.gender, 'male');
  assert.ok(
    (GATHERING_GEMINI_MALE_VOICES as readonly string[]).includes(
      r1.profile.geminiVoiceName
    )
  );
  assert.ok(
    (GATHERING_SONIOX_MALE_VOICES as readonly string[]).includes(
      r1.profile.sonioxVoiceName
    )
  );
  assert.equal(r1.profile.speechDurationMs, 2500);
  assert.equal(r1.readyForClone, false);
  assert.equal(r1.enrollmentPcm, undefined);

  // Second 2500ms chunk pushes Speaker 1 over GATHERING_CLONE_MIN_SPEECH_MS (4500ms)
  const r2 = reg.recordSpeakerSpeech('1', maleChunk1, 16000);
  assert.equal(r2.profile.speechDurationMs, 5000);
  assert.equal(r2.readyForClone, true);
  assert.ok(r2.enrollmentPcm);
  assert.equal(r2.enrollmentPcm.byteLength, 5000 * 32); // 5s @ 16kHz PCM16

  // Enrollment PCM caps strictly at GATHERING_CLONE_MAX_AUDIO_MS (12000ms) if not yet cloning
  const longChunk = synthVoicedPcm16(115, 10_000, 16000);
  const r3 = reg.recordSpeakerSpeech('1', longChunk, 16000);
  assert.equal(r3.readyForClone, true);
  assert.equal(r3.enrollmentPcm?.byteLength, GATHERING_CLONE_MAX_AUDIO_MS * 32);

  // 3. applyUserUpdate sets customName and locks manual gender override
  const updated = reg.applyUserUpdate('1', {
    customName: '  Marko\u0000  ',
    gender: 'female',
  });
  assert.equal(updated.customName, 'Marko');
  assert.equal(updated.label, 'Marko');
  assert.equal(updated.gender, 'female');
  assert.ok(
    (GATHERING_GEMINI_FEMALE_VOICES as readonly string[]).includes(
      updated.geminiVoiceName
    )
  );
  assert.ok(
    (GATHERING_SONIOX_FEMALE_VOICES as readonly string[]).includes(
      updated.sonioxVoiceName
    )
  );

  // Subsequent low-pitch speech does NOT override locked manual gender!
  const afterManual = reg.recordSpeakerSpeech('1', maleChunk1, 16000);
  assert.equal(afterManual.profile.gender, 'female');

  // Clearing customName reverts label back to "Speaker 1"
  const cleared = reg.applyUserUpdate('1', { customName: '' });
  assert.equal(cleared.customName, undefined);
  assert.equal(cleared.label, 'Speaker 1');

  // 4. markCloning / markCloned / markCloneFailed & GATHERING_MAX_CLONED_SPEAKERS cap
  assert.equal(reg.markCloning('1'), true);
  assert.equal(reg.markCloning('1'), false); // already cloning
  assert.equal(reg.markCloned('1', 'soniox_voice_1'), true);
  assert.equal(reg.getProfile('1')?.voiceStatus, 'cloned');
  assert.equal(reg.getProfile('1')?.clonedVoiceId, 'soniox_voice_1');

  // Clone speakers 2..6 (reaching max 6 cloned speakers)
  for (let i = 2; i <= 6; i++) {
    reg.ensureSpeaker(String(i));
    assert.equal(reg.markCloning(String(i)), true);
    assert.equal(reg.markCloned(String(i), `soniox_voice_${i}`), true);
  }

  // Speaker 7 wraps colorIndex to (7-1)%6 === 0 and cannot start cloning due to cap
  const s7 = reg.ensureSpeaker('7');
  assert.equal(s7.label, 'Speaker 7');
  assert.equal(s7.colorIndex, 0);
  const r7 = reg.recordSpeakerSpeech('7', synthVoicedPcm16(220, 5000, 16000), 16000);
  assert.equal(r7.readyForClone, false);
  assert.equal(reg.markCloning('7'), false);

  // If Speaker 6 fails cloning, slot opens up for Speaker 7 and Speaker 6 returns to preset for one retry!
  assert.equal(reg.markCloneFailed('6'), true);
  assert.equal(reg.getProfile('6')?.voiceStatus, 'preset');
  assert.equal(reg.getProfile('6')?.clonedVoiceId, undefined);
  assert.equal(reg.markCloning('7'), true);

  // 5. resolveEffectiveSpeakerId falls back to last room speaker within 6000ms, else '1'
  assert.equal(reg.resolveEffectiveSpeakerId('3', 20_000), '3');
  assert.equal(reg.resolveEffectiveSpeakerId(undefined, 25_500), '3');
  assert.equal(reg.resolveEffectiveSpeakerId('', 26_000), '3');
  assert.equal(reg.resolveEffectiveSpeakerId(undefined, 26_001), '1');

  // 6. getAllProfiles returns snapshots of all 7 speakers
  assert.equal(reg.getAllProfiles().length, 7);

  // Distinct male voices across 6 male speakers
  const fresh = new GatheringSpeakerRegistry();
  const maleVoices = new Set<string>();
  const malePcm = synthVoicedPcm16(115, 300, 16000);
  for (let i = 1; i <= 6; i++) {
    const res = fresh.recordSpeakerSpeech(String(i), malePcm, 16000);
    assert.equal(res.profile.gender, 'male');
    maleVoices.add(res.profile.geminiVoiceName);
  }
  assert.equal(maleVoices.size, 6);
  clock += 100;
});

test('GatheringSpeakerRegistry voiceAutoMatch locks distinct acoustic preset voices after 1800ms and rematches on gender override', () => {
  const reg = new GatheringSpeakerRegistry({
    voiceAutoMatch: true,
    partnerLang: 'en',
  });
  const americanMalePool = [
    'Nathan',
    'Reid',
    'Adrian',
    'Logan',
    'Shane',
    'Trevor',
    'Bryce',
  ];
  const americanFemalePool = [
    'Juliet',
    'Colleen',
    'Grace',
    'Hazel',
    'Iris',
    'Brooke',
    'Nora',
    'Piper',
  ];
  const maleChunk = synthVoicedPcm16(120, 1000, 16000);

  // First 1000ms: below 1800ms preset match threshold; pitch already infers male
  const p1 = reg.recordSpeakerSpeech('1', maleChunk, 16000);
  assert.equal(p1.profile.gender, 'male');

  // Second 1000ms -> 2000ms >= 1800ms -> acoustic match locks an American male preset
  const p2 = reg.recordSpeakerSpeech('1', maleChunk, 16000);
  assert.ok(
    americanMalePool.includes(p2.profile.sonioxVoiceName),
    `expected American male preset, got ${p2.profile.sonioxVoiceName}`
  );
  const locked = p2.profile.sonioxVoiceName;

  // Further speech keeps the locked voice stable instead of flipping on every turn
  const p3 = reg.recordSpeakerSpeech('1', synthVoicedPcm16(90, 1000, 16000), 16000);
  assert.equal(p3.profile.sonioxVoiceName, locked);

  // Second speaker with similar acoustics gets a distinct American male preset
  reg.recordSpeakerSpeech('2', maleChunk, 16000);
  const s2 = reg.recordSpeakerSpeech('2', maleChunk, 16000);
  assert.ok(americanMalePool.includes(s2.profile.sonioxVoiceName));
  assert.notEqual(s2.profile.sonioxVoiceName, locked);

  // Manual gender change recomputes acoustic match from accumulated PCM using female pool
  const updated = reg.applyUserUpdate('1', { gender: 'female' });
  assert.equal(updated.gender, 'female');
  assert.ok(
    americanFemalePool.includes(updated.sonioxVoiceName),
    `expected American female preset after gender override, got ${updated.sonioxVoiceName}`
  );

  // Estonian partnerLang matches the European accent pool
  const etReg = new GatheringSpeakerRegistry({
    voiceAutoMatch: true,
    partnerLang: 'et',
  });
  const etMale = [
    'Bohdan',
    'Jonas',
    'Tobias',
    'Marek',
    'Stefan',
    'Bryce',
  ];
  etReg.recordSpeakerSpeech('1', maleChunk, 16000);
  const etProfile = etReg.recordSpeakerSpeech('1', maleChunk, 16000);
  assert.ok(
    etMale.includes(etProfile.profile.sonioxVoiceName),
    `expected European male preset, got ${etProfile.profile.sonioxVoiceName}`
  );
});

test('GatheringSpeakerRegistry.getCloneReadySpeakers returns ready preset speakers in order, enforces min speech and slot cap, and skips cloning/cloned/failed', () => {
  const reg = new GatheringSpeakerRegistry({ maxClonedSpeakers: 2 });

  // Below cloneMinSpeechMs threshold -> not ready
  reg.recordSpeakerSpeech('1', synthVoicedPcm16(120, 2000, 16000), 16000);
  assert.deepEqual(reg.getCloneReadySpeakers(), []);

  // Speaker 1 crosses threshold (2s + 3s = 5s); speaker 2 ready at 8 kHz; speaker 3 exceeds 2-slot cap
  reg.recordSpeakerSpeech('1', synthVoicedPcm16(120, 3000, 16000), 16000);
  reg.recordSpeakerSpeech('2', synthVoicedPcm16(200, 5000, 8000), 8000);
  reg.recordSpeakerSpeech('3', synthVoicedPcm16(120, 5000, 16000), 16000);

  const ready = reg.getCloneReadySpeakers();
  assert.deepEqual(
    ready.map((r) => r.speakerId),
    ['1', '2']
  );
  assert.equal(ready[0]?.sampleRate, 16000);
  assert.equal(ready[0]?.enrollmentPcm.byteLength, 5000 * 32);
  assert.equal(ready[1]?.sampleRate, 8000);
  assert.equal(ready[1]?.enrollmentPcm.byteLength, 5000 * 16);

  // Mark 1 cloning -> skips cloning speaker, leaves one remaining slot for speaker 2
  assert.equal(reg.markCloning('1'), true);
  assert.deepEqual(
    reg.getCloneReadySpeakers().map((r) => r.speakerId),
    ['2']
  );

  // Mark 1 cloned -> skips cloned speaker too
  assert.equal(reg.markCloned('1', 'voice_1'), true);
  assert.deepEqual(
    reg.getCloneReadySpeakers().map((r) => r.speakerId),
    ['2']
  );

  // Speaker 2 fails -> failed speaker skipped, active clone count remains 1, slot opens for speaker 3
  assert.equal(reg.markCloneFailed('2'), true);
  assert.deepEqual(
    reg.getCloneReadySpeakers().map((r) => r.speakerId),
    ['3']
  );

  // Speaker 3 starts cloning -> all 2 slots active -> no ready speakers returned
  assert.equal(reg.markCloning('3'), true);
  assert.deepEqual(reg.getCloneReadySpeakers(), []);
});

test('FaceToFaceVoiceCloneTracker accumulates clean PCM per slot, caps enrollment audio, defers pending slots, and enforces clone state transitions', () => {
  const tracker = new FaceToFaceVoiceCloneTracker({
    cloneMinSpeechMs: 4_500,
    cloneMaxAudioMs: 12_000,
  });

  // Empty PCM is ignored
  const empty = tracker.recordSpeech('f2f-partner', Buffer.alloc(0), 16000);
  assert.equal(empty.readyForClone, false);

  // Below threshold -> buffers silently and returns current sample rate
  const p1 = tracker.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(120, 2500, 16000),
    16000
  );
  assert.equal(p1.readyForClone, false);
  assert.equal(p1.enrollmentPcm, undefined);
  assert.equal(p1.sampleRate, 16000);
  assert.deepEqual(tracker.getPendingCloneSlots(), []);
  assert.equal(tracker.hasActiveOrPendingClones(), false);

  // Aggregate reaches threshold -> ready with capped enrollment PCM
  const p2 = tracker.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(120, 2500, 16000),
    16000
  );
  assert.equal(p2.readyForClone, true);
  assert.equal(p2.sampleRate, 16000);
  assert.equal(p2.enrollmentPcm?.byteLength, 5000 * 32);

  // Pending slot for deferred unmute trigger (still 'preset')
  let pending = tracker.getPendingCloneSlots();
  assert.deepEqual(
    pending.map((p) => p.slot),
    ['f2f-partner']
  );
  assert.equal(pending[0]?.sampleRate, 16000);
  assert.equal(pending[0]?.enrollmentPcm.byteLength, 5000 * 32);

  // Further speech while preset keeps capped at cloneMaxAudioMs (12s @ 16kHz)
  const p3 = tracker.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(120, 10_000, 16000),
    16000
  );
  assert.equal(p3.readyForClone, true);
  assert.equal(p3.enrollmentPcm?.byteLength, 12_000 * 32);

  // markCloning clears pending PCM and transitions preset -> cloning
  assert.equal(tracker.markCloning('f2f-partner'), true);
  assert.equal(tracker.markCloning('f2f-partner'), false);
  assert.deepEqual(tracker.getPendingCloneSlots(), []);
  assert.equal(tracker.hasActiveOrPendingClones(), true);
  assert.equal(tracker.getClonedVoiceId('f2f-partner'), undefined);

  // Speech during cloning/cloned/failed is ignored
  const ignored = tracker.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(120, 5000, 16000),
    16000
  );
  assert.equal(ignored.readyForClone, false);
  assert.equal(tracker.getClonedVoiceId('f2f-partner'), undefined);

  // markCloned stores UUID only from cloning
  assert.equal(tracker.markCloned('f2f-partner', ''), false);
  assert.equal(tracker.markCloned('f2f-partner', 'voice_uuid_partner'), true);
  assert.equal(tracker.markCloned('f2f-partner', 'other'), false);
  assert.equal(
    tracker.getClonedVoiceId('f2f-partner'),
    'voice_uuid_partner'
  );
  assert.equal(tracker.hasActiveOrPendingClones(), true);

  // Second slot can accumulate at 8 kHz independently and fail cleanly
  const th1 = tracker.recordSpeech(
    'f2f-th',
    synthVoicedPcm16(220, 5000, 8000),
    8000
  );
  assert.equal(th1.readyForClone, true);
  assert.equal(th1.sampleRate, 8000);
  assert.equal(th1.enrollmentPcm?.byteLength, 5000 * 16);
  assert.equal(tracker.markCloning('f2f-th'), true);
  assert.equal(tracker.markCloneFailed('f2f-th'), true);
  assert.equal(tracker.markCloneFailed('f2f-th'), false);
  assert.equal(tracker.getClonedVoiceId('f2f-th'), undefined);

  // First failure resets slot to 'preset' so fresh speech can retry once
  const retry = tracker.recordSpeech(
    'f2f-th',
    synthVoicedPcm16(220, 5000, 8000),
    8000
  );
  assert.equal(retry.readyForClone, true);
  assert.equal(retry.sampleRate, 8000);
  assert.equal(tracker.markCloning('f2f-th'), true);
  assert.equal(tracker.markCloneFailed('f2f-th'), true);

  // Second failure permanently marks slot failed and ignores future speech
  const failed = tracker.recordSpeech(
    'f2f-th',
    synthVoicedPcm16(220, 5000, 8000),
    8000
  );
  assert.equal(failed.readyForClone, false);
  assert.equal(tracker.markCloning('f2f-th'), false);

  // setCloneMinSpeechMs clamps >= 1000

  const clamped = new FaceToFaceVoiceCloneTracker({
    cloneMinSpeechMs: 100,
  });
  clamped.setCloneMinSpeechMs(500);
  const belowClamp = clamped.recordSpeech(
    'f2f-th',
    synthVoicedPcm16(220, 900, 16000),
    16000
  );
  assert.equal(belowClamp.readyForClone, false);
  const atClamp = clamped.recordSpeech(
    'f2f-th',
    synthVoicedPcm16(220, 100, 16000),
    16000
  );
  assert.equal(atClamp.readyForClone, true);
});

test('FaceToFaceVoiceCloneTracker ignores near-silent PCM chunks and only accumulates speech-bearing audio', () => {
  const tracker = new FaceToFaceVoiceCloneTracker({ cloneMinSpeechMs: 1000 });

  // Pure silence and faint noise below RMS 0.008 are skipped without diluting samples
  const silent = tracker.recordSpeech(
    'f2f-partner',
    Buffer.alloc(16000 * 2),
    16000
  );
  assert.equal(silent.readyForClone, false);
  const faint = tracker.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(180, 1000, 16000, 0.005),
    16000
  );
  assert.equal(faint.readyForClone, false);
  assert.deepEqual(tracker.getPendingCloneSlots(), []);

  // Voiced audio alone reaches the 1s threshold; silence contributes zero bytes
  const firstHalf = tracker.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(180, 500, 16000),
    16000
  );
  assert.equal(firstHalf.readyForClone, false);
  const secondHalf = tracker.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(180, 500, 16000),
    16000
  );
  assert.equal(secondHalf.readyForClone, true);
  assert.equal(secondHalf.enrollmentPcm?.byteLength, 1000 * 32);
});

test('FaceToFaceVoiceCloneTracker retries a failed clone once on fresh speech then fails permanently', () => {
  const tracker = new FaceToFaceVoiceCloneTracker({ cloneMinSpeechMs: 1000 });

  const first = tracker.recordSpeech(
    'f2f-th',
    synthVoicedPcm16(220, 1000, 16000),
    16000
  );
  assert.equal(first.readyForClone, true);
  assert.equal(tracker.markCloning('f2f-th'), true);
  assert.equal(tracker.markCloneFailed('f2f-th'), true);
  assert.deepEqual(tracker.getPendingCloneSlots(), []);

  // Slot returned to preset; fresh speech retriggers enrollment
  const retry = tracker.recordSpeech(
    'f2f-th',
    synthVoicedPcm16(220, 1000, 16000),
    16000
  );
  assert.equal(retry.readyForClone, true);
  assert.equal(tracker.markCloning('f2f-th'), true);
  assert.equal(tracker.markCloneFailed('f2f-th'), true);

  // Second failure is permanent
  const afterSecondFailure = tracker.recordSpeech(
    'f2f-th',
    synthVoicedPcm16(220, 1000, 16000),
    16000
  );
  assert.equal(afterSecondFailure.readyForClone, false);
  assert.equal(tracker.markCloning('f2f-th'), false);
});

test('GatheringSpeakerRegistry ignores near-silent PCM chunks and only accumulates speech-bearing audio', () => {
  const reg = new GatheringSpeakerRegistry({ cloneMinSpeechMs: 1000 });

  // Pure silence and faint noise below RMS 0.008 are ignored without diluting enrollment
  const silent = reg.recordSpeakerSpeech(
    '1',
    Buffer.alloc(16000 * 2),
    16000
  );
  assert.equal(silent.readyForClone, false);
  assert.equal(silent.profile.speechDurationMs, 0);

  const faint = reg.recordSpeakerSpeech(
    '1',
    synthVoicedPcm16(180, 1000, 16000, 0.005),
    16000
  );
  assert.equal(faint.readyForClone, false);
  assert.equal(faint.profile.speechDurationMs, 0);
  assert.deepEqual(reg.getCloneReadySpeakers(), []);

  // Voiced audio alone reaches the 1s threshold; silence contributed zero bytes
  const firstHalf = reg.recordSpeakerSpeech(
    '1',
    synthVoicedPcm16(180, 500, 16000),
    16000
  );
  assert.equal(firstHalf.readyForClone, false);
  const secondHalf = reg.recordSpeakerSpeech(
    '1',
    synthVoicedPcm16(180, 500, 16000),
    16000
  );
  assert.equal(secondHalf.readyForClone, true);
  assert.equal(secondHalf.enrollmentPcm?.byteLength, 1000 * 32);
});

test('GatheringSpeakerRegistry retries a failed clone once on fresh speech then fails permanently', () => {
  const reg = new GatheringSpeakerRegistry({ cloneMinSpeechMs: 1000 });
  const voiced = () => synthVoicedPcm16(120, 1000, 16000);

  const first = reg.recordSpeakerSpeech('1', voiced(), 16000);
  assert.equal(first.readyForClone, true);
  assert.equal(reg.markCloning('1'), true);
  assert.equal(reg.markCloneFailed('1'), true);
  assert.equal(reg.getProfile('1')?.voiceStatus, 'preset');
  assert.equal(reg.getProfile('1')?.clonedVoiceId, undefined);
  assert.deepEqual(reg.getCloneReadySpeakers(), []);

  // Fresh speech after the first failure retriggers enrollment
  const retry = reg.recordSpeakerSpeech('1', voiced(), 16000);
  assert.equal(retry.readyForClone, true);
  assert.equal(reg.markCloning('1'), true);
  assert.equal(reg.markCloneFailed('1'), true);
  assert.equal(reg.getProfile('1')?.voiceStatus, 'failed');

  // Second failure is permanent and ignores future speech
  const afterSecondFailure = reg.recordSpeakerSpeech('1', voiced(), 16000);
  assert.equal(afterSecondFailure.readyForClone, false);
  assert.equal(reg.markCloning('1'), false);

  // maxCloneAttempts is configurable
  const singleAttempt = new GatheringSpeakerRegistry({
    cloneMinSpeechMs: 1000,
    maxCloneAttempts: 1,
  });
  const once = singleAttempt.recordSpeakerSpeech('1', voiced(), 16000);
  assert.equal(once.readyForClone, true);
  assert.equal(singleAttempt.markCloning('1'), true);
  assert.equal(singleAttempt.markCloneFailed('1'), true);
  assert.equal(singleAttempt.getProfile('1')?.voiceStatus, 'failed');
});
