import assert from 'node:assert/strict';
import test from 'node:test';
import type { LiveBinaryAudioFrameTelemetry } from '../../httpSecurity.ts';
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
  GATHERING_SPEAKER_FALLBACK_WINDOW_MS,
  KPA2_CLEAN_SPEECH_MIN_PROB,
  FaceToFaceVoiceCloneTracker,
  GatheringSpeakerRegistry,
  SpeakerPcmRingBuffer,
  estimateSpeakerPitchHz,
  inferGenderFromPitchHz,
  invertLevelerGainPcm16,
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

function scalePcm16(pcm: Buffer, gain: number): Buffer {
  const sampleCount = Math.floor(pcm.byteLength / 2);
  const out = Buffer.allocUnsafe(pcm.byteLength);
  for (let i = 0; i < sampleCount; i++) {
    const scaled = Math.round(pcm.readInt16LE(i * 2) * gain);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, scaled)), i * 2);
  }
  return out;
}

function pcm16Rms(pcm: Buffer): number {
  const sampleCount = Math.floor(pcm.byteLength / 2);
  if (sampleCount <= 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = pcm.readInt16LE(i * 2) / 32768;
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
}

function makeTelemetry(
  overrides: Partial<LiveBinaryAudioFrameTelemetry> = {}
): LiveBinaryAudioFrameTelemetry {
  return {
    sileroSpeechProb: 0.95,
    levelerGainDb: 0,
    isPlaybackActive: false,
    isVpioConverged: true,
    isImpulseClamped: false,
    ...overrides,
  };
}

function makeConstantPcm16(
  durationMs: number,
  sampleValue: number,
  sampleRate = 16000
): Buffer {
  const sampleCount = Math.round((durationMs / 1000) * sampleRate);
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    buf.writeInt16LE(sampleValue, i * 2);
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

  // Silence, ultra-quiet (< 0.0035 RMS), white noise, and too-short buffers return null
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
  assert.equal(GATHERING_SPEAKER_FALLBACK_WINDOW_MS, 2500);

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

  // 5. resolveEffectiveSpeakerId falls back to last room speaker within 2500ms, else '1'
  assert.equal(reg.resolveEffectiveSpeakerId('3', 20_000), '3');
  assert.equal(reg.resolveEffectiveSpeakerId(undefined, 22_500), '3');
  assert.equal(reg.resolveEffectiveSpeakerId('', 22_500), '3');
  assert.equal(reg.resolveEffectiveSpeakerId(undefined, 22_501), '1');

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

test('GatheringSpeakerRegistry uses a 2500ms fallback window and untagged turns never refresh it', () => {
  let clock = 1000;
  const reg = new GatheringSpeakerRegistry({ now: () => clock });
  const pcm = synthVoicedPcm16(125, 300, 16000);

  // Explicit speaker tag refreshes the sticky fallback speaker.
  assert.equal(reg.resolveEffectiveSpeakerId('3', 10_000), '3');
  // Untagged speech from another speaker MUST NOT refresh the sticky fallback window.
  reg.recordSpeakerSpeech('7', pcm, 16000, 11_000, false);
  assert.equal(reg.resolveEffectiveSpeakerId(undefined, 12_000), '3');
  assert.equal(reg.resolveEffectiveSpeakerId(undefined, 12_500), '3');
  assert.equal(reg.resolveEffectiveSpeakerId(undefined, 12_501), '1');

  // Tagged speech still refreshes normally (default hasExplicitSpeakerTag = true).
  reg.recordSpeakerSpeech('2', pcm, 16000, 13_000);
  assert.equal(reg.resolveEffectiveSpeakerId(undefined, 15_500), '2');
  // Untagged turn after expiry cannot extend or become the fallback speaker.
  reg.recordSpeakerSpeech('7', pcm, 16000, 15_501, false);
  assert.equal(reg.resolveEffectiveSpeakerId(undefined, 15_501), '1');

  // Explicit untagged=false default behavior remains backed by the callback clock.
  clock = 16_000;
  reg.recordSpeakerSpeech('4', pcm, 16000, 16_000, true);
  assert.equal(reg.resolveEffectiveSpeakerId(undefined, 18_499), '4');
  assert.equal(reg.resolveEffectiveSpeakerId(undefined, 18_501), '1');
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

  // Pure silence and faint noise below RMS 0.0035 are skipped without diluting samples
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

  // Pure silence and faint noise below RMS 0.0035 are ignored without diluting enrollment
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

function synthDcOffsetPcm16(
  durationMs: number,
  sampleRate = 16000,
  amplitude = 0.009
): Buffer {
  const numSamples = Math.round((durationMs / 1000) * sampleRate);
  const buf = Buffer.alloc(numSamples * 2);
  const value = Math.round(amplitude * 32768);
  for (let i = 0; i < numSamples; i++) {
    buf.writeInt16LE(value, i * 2);
  }
  return buf;
}

test('GatheringSpeakerRegistry voiceAutoMatch locks null-profile noisy speech and never rematches real voiced speech', () => {
  const reg = new GatheringSpeakerRegistry({
    voiceAutoMatch: true,
    partnerLang: 'en',
  });

  // 1800ms of DC offset noise at ~0.009 RMS passes the 0.0035 speech-bearing gate but
  // has zero centered RMS so extractVoiceAcousticProfile returns null.
  const dc = synthDcOffsetPcm16(1800, 16000, 0.009);
  const noisy = reg.recordSpeakerSpeech('1', dc, 16000);
  assert.equal(noisy.profile.speechDurationMs, 1800);
  assert.equal(noisy.profile.gender, 'neutral');
  assert.equal(noisy.profile.estimatedPitchHz, undefined);
  assert.equal(noisy.profile.sonioxVoiceName, 'Grace');
  assert.equal(noisy.readyForClone, false);

  // Even though no acoustic profile existed, presetMatched locked true; later clear
  // voiced male speech updates pitch/gender but sonioxVoiceName stays stuck at Grace.
  const voiced = reg.recordSpeakerSpeech(
    '1',
    synthVoicedPcm16(120, 500, 16000),
    16000
  );
  assert.equal(voiced.profile.gender, 'male');
  assert.equal(voiced.profile.sonioxVoiceName, 'Grace');
  assert.ok(
    (GATHERING_GEMINI_MALE_VOICES as readonly string[]).includes(
      voiced.profile.geminiVoiceName
    )
  );

  // Control: without the earlier unvoiced chunk, the same male speech selects a male Soniox voice.
  const control = new GatheringSpeakerRegistry({
    voiceAutoMatch: true,
    partnerLang: 'en',
  });
  const controlVoiced = control.recordSpeakerSpeech(
    '1',
    synthVoicedPcm16(120, 500, 16000),
    16000
  );
  assert.equal(controlVoiced.profile.gender, 'male');
  assert.equal(controlVoiced.profile.sonioxVoiceName, 'Adrian');
});

test('GatheringSpeakerRegistry manual gender update with null acoustic profile locks starter voice for manual gender', () => {
  const reg = new GatheringSpeakerRegistry({
    voiceAutoMatch: true,
    partnerLang: 'en',
  });
  reg.recordSpeakerSpeech('1', synthDcOffsetPcm16(1800, 16000, 0.009), 16000);
  assert.equal(reg.getProfile('1')?.gender, 'neutral');
  assert.equal(reg.getProfile('1')?.sonioxVoiceName, 'Grace');

  const updated = reg.applyUserUpdate('1', { gender: 'female' });
  assert.equal(updated.gender, 'female');
  // current neutral starter Grace is in the female pool, then forced matcher with null
  // acoustics selects the female American starter Hazel and locks presetMatched=true.
  assert.equal(updated.sonioxVoiceName, 'Hazel');
  assert.equal(updated.sonioxVoiceName, 'Hazel');

  const afterVoice = reg.recordSpeakerSpeech(
    '1',
    synthVoicedPcm16(230, 1000, 16000),
    16000
  );
  assert.equal(afterVoice.profile.gender, 'female');
  assert.equal(afterVoice.profile.sonioxVoiceName, 'Hazel');
});

test('GatheringSpeakerRegistry changes pitch-inferred gender automatically while preserving presetMatched Soniox voice', () => {
  const reg = new GatheringSpeakerRegistry({
    voiceAutoMatch: true,
    partnerLang: 'en',
  });
  const first = reg.recordSpeakerSpeech(
    '1',
    synthVoicedPcm16(120, 2000, 16000),
    16000
  );
  assert.equal(first.profile.gender, 'male');
  const lockedSoniox = first.profile.sonioxVoiceName;
  assert.ok(
    (GATHERING_SONIOX_MALE_VOICES as readonly string[]).includes(lockedSoniox)
  );

  // First female chunk makes rolling pitch median [120, 230] -> 175 => neutral
  const mid = reg.recordSpeakerSpeech(
    '1',
    synthVoicedPcm16(230, 1000, 16000),
    16000
  );
  assert.equal(mid.profile.gender, 'neutral');
  assert.equal(mid.profile.sonioxVoiceName, lockedSoniox);

  // Second female chunk makes median 230 => female; Soniox voice stays locked
  const female = reg.recordSpeakerSpeech(
    '1',
    synthVoicedPcm16(230, 1000, 16000),
    16000
  );
  assert.equal(female.profile.gender, 'female');
  assert.equal(female.profile.sonioxVoiceName, lockedSoniox);
  assert.ok(
    (GATHERING_GEMINI_FEMALE_VOICES as readonly string[]).includes(
      female.profile.geminiVoiceName
    )
  );
});

test('GatheringSpeakerRegistry markCloned/markCloneFailed do not require cloning status and interact with clone caps', () => {
  // markCloned on fresh preset speaker succeeds without markCloning
  const reg = new GatheringSpeakerRegistry();
  reg.ensureSpeaker('1');
  assert.equal(reg.markCloned('1', '  voice-fresh  '), true);
  assert.equal(reg.getProfile('1')?.voiceStatus, 'cloned');
  assert.equal(reg.getProfile('1')?.clonedVoiceId, 'voice-fresh');
  // Re-marking an already-cloned speaker with a new voice also succeeds while cap allows
  assert.equal(reg.markCloned('1', 'voice-replaced'), true);
  assert.equal(reg.getProfile('1')?.clonedVoiceId, 'voice-replaced');
  // Blank voice id rejected without changing state; unknown speaker rejected
  assert.equal(reg.markCloned('1', '   '), false);
  assert.equal(reg.getProfile('1')?.clonedVoiceId, 'voice-replaced');
  assert.equal(reg.markCloned('missing', 'voice-x'), false);
  assert.equal(reg.markCloneFailed('missing'), false);

  // markCloneFailed on preset increments attempts and transitions preset->failed at 2
  const presetReg = new GatheringSpeakerRegistry();
  presetReg.ensureSpeaker('1');
  assert.equal(presetReg.markCloneFailed('1'), true);
  assert.equal(presetReg.getProfile('1')?.voiceStatus, 'preset');
  assert.equal(presetReg.getProfile('1')?.clonedVoiceId, undefined);
  assert.equal(presetReg.markCloneFailed('1'), true);
  assert.equal(presetReg.getProfile('1')?.voiceStatus, 'failed');
  assert.equal(presetReg.markCloneFailed('1'), true);
  assert.equal(presetReg.getProfile('1')?.voiceStatus, 'failed');

  // maxCloneAttempts=1 fails immediately even from preset
  const oneAttempt = new GatheringSpeakerRegistry({ maxCloneAttempts: 1 });
  oneAttempt.ensureSpeaker('1');
  assert.equal(oneAttempt.markCloneFailed('1'), true);
  assert.equal(oneAttempt.getProfile('1')?.voiceStatus, 'failed');

  // markCloneFailed on a cloned speaker clears clonedVoiceId and reverts to preset/failed
  const clonedFail = new GatheringSpeakerRegistry();
  clonedFail.ensureSpeaker('1');
  assert.equal(clonedFail.markCloned('1', 'voice-1'), true);
  assert.equal(clonedFail.markCloneFailed('1'), true);
  assert.equal(clonedFail.getProfile('1')?.voiceStatus, 'preset');
  assert.equal(clonedFail.getProfile('1')?.clonedVoiceId, undefined);
  assert.equal(clonedFail.markCloneFailed('1'), true);
  assert.equal(clonedFail.getProfile('1')?.voiceStatus, 'failed');
  // markCloned from failed revives to cloned when cap allows (no status guard)
  assert.equal(clonedFail.markCloned('1', 'voice-revived'), true);
  assert.equal(clonedFail.getProfile('1')?.voiceStatus, 'cloned');
  assert.equal(clonedFail.getProfile('1')?.clonedVoiceId, 'voice-revived');

  // markCloning after failed retry with default 2 attempts
  const retryReg = new GatheringSpeakerRegistry({ cloneMinSpeechMs: 500 });
  retryReg.ensureSpeaker('1');
  assert.equal(retryReg.markCloning('1'), true);
  assert.equal(retryReg.markCloneFailed('1'), true);
  assert.equal(retryReg.getProfile('1')?.voiceStatus, 'preset');
  assert.equal(retryReg.markCloning('1'), true);
  assert.equal(retryReg.getProfile('1')?.voiceStatus, 'cloning');
  assert.equal(retryReg.markCloneFailed('1'), true);
  assert.equal(retryReg.getProfile('1')?.voiceStatus, 'failed');
  assert.equal(retryReg.markCloning('1'), false);

  // Clone cap interaction: maxClonedSpeakers=1
  const capped = new GatheringSpeakerRegistry({ maxClonedSpeakers: 1 });
  capped.ensureSpeaker('1');
  capped.ensureSpeaker('2');
  assert.equal(capped.markCloning('1'), true);
  assert.equal(capped.markCloned('1', 'v1'), true);
  // Speaker 2 cannot start cloning or jump straight to cloned due to cap
  assert.equal(capped.markCloning('2'), false);
  assert.equal(capped.markCloned('2', 'v2'), false);
  assert.equal(capped.getProfile('2')?.voiceStatus, 'preset');
  // markCloneFailed ignores cap/status and still returns true
  assert.equal(capped.markCloneFailed('2'), true);
  assert.equal(capped.getProfile('2')?.voiceStatus, 'preset');
  // Already-cloned speaker 1 can replace its own voice despite full cap (self excluded)
  assert.equal(capped.markCloned('1', 'v1b'), true);
  assert.equal(capped.getProfile('1')?.clonedVoiceId, 'v1b');
  // Failing speaker 1 releases the active clone slot so speaker 2 can clone
  assert.equal(capped.markCloneFailed('1'), true);
  assert.equal(capped.markCloning('2'), true);
  assert.equal(capped.markCloned('2', 'v2'), true);

  // maxClonedSpeakers=0 blocks markCloning and markCloned but not markCloneFailed
  const zeroCap = new GatheringSpeakerRegistry({ maxClonedSpeakers: 0 });
  zeroCap.ensureSpeaker('1');
  assert.equal(zeroCap.markCloning('1'), false);
  assert.equal(zeroCap.markCloned('1', 'v0'), false);
  const speech = zeroCap.recordSpeakerSpeech(
    '1',
    synthVoicedPcm16(120, 5000, 16000),
    16000
  );
  assert.equal(speech.readyForClone, false);
  assert.deepEqual(zeroCap.getCloneReadySpeakers(), []);
  assert.equal(zeroCap.markCloneFailed('1'), true);
  assert.equal(zeroCap.getProfile('1')?.voiceStatus, 'preset');
  assert.equal(zeroCap.markCloneFailed('1'), true);
  assert.equal(zeroCap.getProfile('1')?.voiceStatus, 'failed');
  assert.equal(zeroCap.markCloning('1'), false);
});

test('SpeakerPcmRingBuffer trims fractional-ms heads, ignores odd bytes, and rejects invalid/negative ranges', () => {
  const ring = new SpeakerPcmRingBuffer({ maxDurationMs: 100.3, sampleRate: 16000 });
  // 6401 bytes -> trailing odd byte ignored, 6400 bytes = 200ms @16k
  ring.pushPcm(Buffer.alloc(6401, 5));
  assert.equal(ring.totalAudioMs, 200);
  // cutoff 99.7ms -> trimSamples floor(1595.2)=1595 -> 3190 bytes trimmed
  const trimmed = ring.extractCleanRange(99.6875, 200);
  assert.equal(trimmed.pcm.byteLength, 3210);
  assert.equal(trimmed.durationMs, 100.3125);
  assert.equal(trimmed.pcm[0], 5);
  // Head starts at 99.6875ms now; earlier ranges return empty
  assert.equal(ring.extractCleanRange(0, 99.6875).durationMs, 0);
  const slice = ring.extractCleanRange(99.6875, 100);
  assert.equal(slice.pcm.byteLength, 10);
  assert.equal(slice.durationMs, 0.3125);

  // Multiple chunks: old chunks dropped entirely, fractional head of retained chunk trimmed
  const multi = new SpeakerPcmRingBuffer({ maxDurationMs: 5, sampleRate: 16000 });
  multi.pushPcm(Buffer.alloc(100, 1)); // 3.125ms
  multi.pushPcm(Buffer.alloc(100, 2)); // 3.125ms -> total 6.25ms
  multi.pushPcm(Buffer.alloc(200, 3)); // 6.25ms -> total 12.5ms; cutoff 7.5ms
  assert.equal(multi.totalAudioMs, 12.5);
  const retained = multi.extractCleanRange(0, 100);
  assert.equal(retained.pcm.byteLength, 160); // 80 samples = 5ms
  assert.equal(retained.durationMs, 5);
  assert.equal(retained.pcm.every((b) => b === 3), true);

  // Odd byte input trims to even bytes; sub-2-byte pushes are ignored
  const odd = new SpeakerPcmRingBuffer({ maxDurationMs: 1000, sampleRate: 16000 });
  odd.pushPcm(Buffer.alloc(5, 7));
  assert.equal(odd.totalAudioMs, 0.125);
  odd.pushPcm(Buffer.alloc(1, 9));
  odd.pushPcm(Buffer.alloc(0));
  assert.equal(odd.totalAudioMs, 0.125);
  const oddExtract = odd.extractCleanRange(0, 0.125);
  assert.equal(oddExtract.pcm.byteLength, 4);
  assert.equal(oddExtract.durationMs, 0.125);

  // Negative start with positive end slices from the beginning; reversed/equal/invalid ranges empty
  const negatives = new SpeakerPcmRingBuffer({ maxDurationMs: 1000, sampleRate: 16000 });
  negatives.pushPcm(Buffer.alloc(16000, 9)); // 500ms
  const negStart = negatives.extractCleanRange(-50, 100);
  assert.equal(negStart.durationMs, 100);
  assert.equal(negStart.pcm.byteLength, 3200);
  assert.equal(negStart.pcm[0], 9);
  assert.equal(negatives.extractCleanRange(100, 100).durationMs, 0);
  assert.equal(negatives.extractCleanRange(200, 100).durationMs, 0);
  assert.equal(negatives.extractCleanRange(-100, -50).durationMs, 0);
  assert.equal(negatives.extractCleanRange(Number.NaN, 100).durationMs, 0);
  assert.equal(negatives.extractCleanRange(0, Number.POSITIVE_INFINITY).durationMs, 0);
  assert.equal(negatives.extractCleanRange(Number.NEGATIVE_INFINITY, 100).durationMs, 0);
  assert.equal(negatives.extractCleanRange(0, 0).durationMs, 0);
});

test('FaceToFaceVoiceCloneTracker resets pending enrollment on sample-rate switch and handles full-buffer zero takeBytes', () => {
  // Sample-rate switch clears old 16k buffered audio and clears pending enrollment
  const tracker = new FaceToFaceVoiceCloneTracker({ cloneMinSpeechMs: 1000 });
  const first16k = tracker.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(120, 1000, 16000),
    16000
  );
  assert.equal(first16k.readyForClone, true);
  assert.equal(tracker.getPendingCloneSlots().length, 1);
  assert.equal(tracker.getPendingCloneSlots()[0]?.enrollmentPcm.byteLength, 32000);

  // Rate switch resets bufferedBytes and pendingEnrollmentPcm; 100ms @8k stays below threshold
  const switched = tracker.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(120, 100, 8000),
    8000
  );
  assert.equal(switched.readyForClone, false);
  assert.equal(switched.sampleRate, 8000);
  assert.deepEqual(tracker.getPendingCloneSlots(), []);

  // Add 900ms @8k -> total 1000ms @8k -> ready with 8k enrollment (16000 bytes)
  const completed = tracker.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(120, 900, 8000),
    8000
  );
  assert.equal(completed.readyForClone, true);
  assert.equal(completed.sampleRate, 8000);
  assert.equal(completed.enrollmentPcm?.byteLength, 16000);
  assert.equal(tracker.getPendingCloneSlots()[0]?.enrollmentPcm.byteLength, 16000);

  // 16k chunk followed by 8k chunk must NOT combine: first 600ms@16k cleared by switch,
  // then 600ms@8k still below 1000ms until a second 8k chunk arrives.
  const switchTracker = new FaceToFaceVoiceCloneTracker({ cloneMinSpeechMs: 1000 });
  assert.equal(
    switchTracker.recordSpeech(
      'f2f-th',
      synthVoicedPcm16(220, 600, 16000),
      16000
    ).readyForClone,
    false
  );
  const first8k = switchTracker.recordSpeech(
    'f2f-th',
    synthVoicedPcm16(220, 600, 8000),
    8000
  );
  assert.equal(first8k.readyForClone, false);
  assert.equal(first8k.sampleRate, 8000);
  const second8k = switchTracker.recordSpeech(
    'f2f-th',
    synthVoicedPcm16(220, 600, 8000),
    8000
  );
  assert.equal(second8k.readyForClone, true);
  assert.equal(second8k.enrollmentPcm?.byteLength, 19200);

  // At exact buffer capacity, takeBytes is 0 on further speech; preset still reports ready
  // with capped enrollment PCM and no buffer growth.
  const capped = new FaceToFaceVoiceCloneTracker({
    cloneMinSpeechMs: 1000,
    cloneMaxAudioMs: 1000,
  });
  const capFirst = capped.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(120, 1000, 16000),
    16000
  );
  assert.equal(capFirst.readyForClone, true);
  assert.equal(capFirst.enrollmentPcm?.byteLength, 32000);
  const capSecond = capped.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(120, 500, 16000),
    16000
  );
  assert.equal(capSecond.readyForClone, true);
  assert.equal(capSecond.enrollmentPcm?.byteLength, 32000);
  assert.equal(capped.getPendingCloneSlots()[0]?.enrollmentPcm.byteLength, 32000);

  // Capacity below minSpeechMs: zero takeBytes prevents ever reaching clone threshold
  const starved = new FaceToFaceVoiceCloneTracker({
    cloneMinSpeechMs: 2000,
    cloneMaxAudioMs: 1000,
  });
  assert.equal(
    starved.recordSpeech('f2f-th', synthVoicedPcm16(220, 1000, 16000), 16000)
      .readyForClone,
    false
  );
  const stillStarved = starved.recordSpeech(
    'f2f-th',
    synthVoicedPcm16(220, 1000, 16000),
    16000
  );
  assert.equal(stillStarved.readyForClone, false);
  assert.deepEqual(starved.getPendingCloneSlots(), []);
});

test('estimateSpeakerPitchHz tracks -46/-48 dBFS soft voices after peak normalization to 0.25 while rejecting sub-floor RMS and white noise', () => {
  // -46 dBFS RMS (~0.0050): peak amplitude ~0.010.
  const softMale46 = estimateSpeakerPitchHz(
    synthVoicedPcm16(115, 250, 16000, 0.01),
    16000
  );
  assert.ok(
    softMale46 !== null && Math.abs(softMale46 - 115) < 3,
    `Expected ~115Hz at -46 dBFS, got ${softMale46}`
  );
  const softFemale46 = estimateSpeakerPitchHz(
    synthVoicedPcm16(225, 250, 16000, 0.01),
    16000
  );
  assert.ok(
    softFemale46 !== null && Math.abs(softFemale46 - 225) < 4,
    `Expected ~225Hz at -46 dBFS, got ${softFemale46}`
  );

  // -48 dBFS RMS (~0.0040): peak amplitude ~0.008.
  const softMale48 = estimateSpeakerPitchHz(
    synthVoicedPcm16(120, 250, 16000, 0.008),
    16000
  );
  assert.ok(
    softMale48 !== null && Math.abs(softMale48 - 120) < 3,
    `Expected ~120Hz at -48 dBFS, got ${softMale48}`
  );
  const softFemale48 = estimateSpeakerPitchHz(
    synthVoicedPcm16(215, 250, 8000, 0.008),
    8000
  );
  assert.ok(
    softFemale48 !== null && Math.abs(softFemale48 - 215) < 4,
    `Expected ~215Hz at -48 dBFS @8k, got ${softFemale48}`
  );

  // Segment peak below 0.0035 returns null immediately; frame RMS below
  // 0.0035 also returns null even when the segment peak clears the floor.
  assert.equal(
    estimateSpeakerPitchHz(synthVoicedPcm16(120, 250, 16000, 0.003), 16000),
    null
  );
  assert.equal(
    estimateSpeakerPitchHz(synthVoicedPcm16(120, 250, 16000, 0.006), 16000),
    null
  );
  // White noise has no CMNDF dip <= 0.15 and must never produce a false F0.
  for (const amplitude of [0.008, 0.05, 0.15, 0.35]) {
    assert.equal(
      estimateSpeakerPitchHz(
        synthWhiteNoisePcm16(300, 16000, amplitude),
        16000
      ),
      null,
      `white noise amplitude ${amplitude} must be unvoiced`
    );
  }
});

test('invertLevelerGainPcm16 inverts gain with rounding/clamping and leaves 0 dB or non-finite gain zero-copy unchanged', () => {
  const pcm = Buffer.alloc(8);
  pcm.writeInt16LE(1000, 0);
  pcm.writeInt16LE(-1000, 2);
  pcm.writeInt16LE(20000, 4);
  pcm.writeInt16LE(-20000, 6);

  assert.equal(invertLevelerGainPcm16(pcm, 0), pcm);
  assert.equal(invertLevelerGainPcm16(pcm, 0.005), pcm);
  assert.equal(invertLevelerGainPcm16(pcm, Number.NaN), pcm);
  assert.equal(invertLevelerGainPcm16(pcm, Number.POSITIVE_INFINITY), pcm);
  assert.equal(invertLevelerGainPcm16(pcm, Number.NEGATIVE_INFINITY), pcm);

  const inverted12 = invertLevelerGainPcm16(pcm, 12);
  assert.equal(inverted12.readInt16LE(0), 251);
  assert.equal(inverted12.readInt16LE(2), -251);
  assert.equal(inverted12.readInt16LE(4), 5024);
  assert.equal(inverted12.readInt16LE(6), -5024);

  // Negative leveler gain means attenuation was applied; inversion boosts and clamps.
  const boosted = invertLevelerGainPcm16(pcm, -12);
  assert.equal(boosted.readInt16LE(4), 32767);
  assert.equal(boosted.readInt16LE(6), -32768);
});

test('SpeakerPcmRingBuffer filters KPA2 chunks by telemetry VAD/playback/impulse while preserving KPA1 legacy behavior', () => {
  const ring = new SpeakerPcmRingBuffer({
    maxDurationMs: 10_000,
    sampleRate: 16000,
  });
  ring.pushPcm(makeConstantPcm16(500, 100), {
    telemetry: makeTelemetry(),
  }); // 0..500 clean
  ring.pushPcm(makeConstantPcm16(500, 200), {
    telemetry: makeTelemetry({
      sileroSpeechProb: KPA2_CLEAN_SPEECH_MIN_PROB - 0.01,
    }),
  }); // 500..1000 low VAD excluded
  ring.pushPcm(makeConstantPcm16(500, 300), {
    telemetry: makeTelemetry({
      sileroSpeechProb: KPA2_CLEAN_SPEECH_MIN_PROB,
    }),
  }); // 1000..1500 boundary clean included
  ring.pushPcm(makeConstantPcm16(500, 400), {
    telemetry: makeTelemetry({ isPlaybackActive: true }),
  }); // 1500..2000 telemetry playback excluded
  ring.pushPcm(makeConstantPcm16(500, 500), {
    telemetry: makeTelemetry({ isImpulseClamped: true }),
  }); // 2000..2500 impulse excluded
  ring.pushPcm(makeConstantPcm16(500, 600), {
    playbackActive: true,
    telemetry: makeTelemetry(),
  }); // 2500..3000 option playback excluded
  ring.pushPcm(makeConstantPcm16(500, 700)); // 3000..3500 KPA1 legacy included

  const extracted = ring.extractCleanRange(0, 3500);
  assert.equal(extracted.durationMs, 1500);
  assert.equal(extracted.pcm.byteLength, 1500 * 32);
  assert.equal(extracted.telemetryFrameCount, 2);
  assert.equal(extracted.pcm.readInt16LE(0), 100);
  assert.equal(extracted.pcm.readInt16LE(16000), 300);
  assert.equal(extracted.pcm.readInt16LE(32000), 700);
  const expectedRms = Math.sqrt(
    (100 ** 2 + 300 ** 2 + 700 ** 2) / (3 * 32768 ** 2)
  );
  assert.ok(
    Math.abs((extracted.physicalRms ?? 0) - expectedRms) < 1e-6,
    `Expected physicalRms ~${expectedRms}, got ${extracted.physicalRms}`
  );

  const strict = ring.extractCleanRange(0, 3500, { minSpeechProb: 0.99 });
  assert.equal(strict.durationMs, 500);
  assert.equal(strict.telemetryFrameCount, 0);
  assert.equal(strict.pcm.readInt16LE(0), 700);
  assert.ok(
    Math.abs((strict.physicalRms ?? 0) - 700 / 32768) < 1e-6,
    'physicalRms should reflect the retained KPA1 chunk'
  );

  // KPA1/legacy chunks (no telemetry) retain exact original result shape and behavior.
  const legacy = new SpeakerPcmRingBuffer({
    maxDurationMs: 5_000,
    sampleRate: 16000,
  });
  const keep = makeConstantPcm16(500, 111);
  legacy.pushPcm(keep, { playbackActive: false });
  legacy.pushPcm(makeConstantPcm16(500, 222), { playbackActive: true });
  const legacyOut = legacy.extractCleanRange(0, 1000);
  assert.deepEqual(legacyOut, { pcm: keep, durationMs: 500 });
  assert.equal('telemetryFrameCount' in legacyOut, false);
  assert.equal('physicalRms' in legacyOut, false);
});

test('extractCleanRange inverts KPA2 leveler gain to preserve physical RMS for loudness, YIN pitch, and voice-clone harvesting', () => {
  const sampleRate = 16000;
  const physical = synthVoicedPcm16(120, 1000, sampleRate, 0.05);
  const levelerGainDb = 12;
  const leveled = scalePcm16(physical, 10 ** (levelerGainDb / 20));
  const ring = new SpeakerPcmRingBuffer({
    maxDurationMs: 5_000,
    sampleRate,
  });
  ring.pushPcm(leveled, {
    telemetry: makeTelemetry({
      levelerGainDb,
      sileroSpeechProb: 0.9,
    }),
  });

  const extracted = ring.extractCleanRange(0, 1000);
  const physicalRms = pcm16Rms(physical);
  const extractedRms = pcm16Rms(extracted.pcm);
  assert.ok(extracted.physicalRms !== undefined);
  assert.ok(
    Math.abs(extracted.physicalRms - physicalRms) / physicalRms < 0.01,
    `Expected inverted physical RMS ~${physicalRms}, got ${extracted.physicalRms}`
  );
  assert.ok(
    Math.abs(extractedRms - physicalRms) / physicalRms < 0.01,
    `Expected extracted PCM RMS ~${physicalRms}, got ${extractedRms}`
  );
  assert.ok(
    Math.abs(extracted.physicalRms - extractedRms) < 1e-12,
    'physicalRms must equal RMS of the returned gain-inverted PCM'
  );
  assert.equal(extracted.telemetryFrameCount, 1);

  // Explicit opt-out returns the boosted client audio for callers that want it.
  const boosted = ring.extractCleanRange(0, 1000, {
    invertLevelerGain: false,
  });
  const boostedRms = pcm16Rms(boosted.pcm);
  assert.ok(
    Math.abs(boostedRms / physicalRms - 10 ** (levelerGainDb / 20)) < 0.02,
    `Expected boosted RMS ratio ~${10 ** (levelerGainDb / 20)}, got ${boostedRms / physicalRms}`
  );
  assert.ok((boosted.physicalRms ?? 0) > extracted.physicalRms * 3.9);

  // 0 dB KPA2 telemetry leaves PCM bytes unchanged.
  const zeroRing = new SpeakerPcmRingBuffer({
    maxDurationMs: 5_000,
    sampleRate,
  });
  zeroRing.pushPcm(physical, {
    telemetry: makeTelemetry({ levelerGainDb: 0 }),
  });
  const zeroOut = zeroRing.extractCleanRange(0, 1000);
  assert.equal(zeroOut.pcm.equals(physical), true);

  // Gain-inverted KPA2 clean slices remain seamlessly usable by downstream
  // Gathering speaker registry and Face-to-Face voice-clone harvesting.
  const registry = new GatheringSpeakerRegistry({ cloneMinSpeechMs: 900 });
  const speech = registry.recordSpeakerSpeech(
    '1',
    extracted.pcm,
    sampleRate
  );
  assert.equal(speech.readyForClone, true);
  assert.equal(Math.round(speech.profile.speechDurationMs), 1000);
  assert.equal(speech.profile.gender, 'male');
  assert.ok(
    speech.profile.estimatedPitchHz !== undefined &&
      Math.abs(speech.profile.estimatedPitchHz - 120) < 3
  );
  const tracker = new FaceToFaceVoiceCloneTracker({ cloneMinSpeechMs: 900 });
  const clone = tracker.recordSpeech('f2f-partner', extracted.pcm, sampleRate);
  assert.equal(clone.readyForClone, true);
  assert.equal(clone.enrollmentPcm?.byteLength, 1000 * 32);
  assert.ok(
    Math.abs((clone.enrollmentPcm ? pcm16Rms(clone.enrollmentPcm) : 0) - physicalRms) /
      physicalRms <
      0.01
  );
});

test('KPA2 soft-onset frames at 0.42 survive extractCleanRange while low-VAD 0.20 noise is excluded', () => {
  assert.equal(KPA2_CLEAN_SPEECH_MIN_PROB, 0.35);
  const ring = new SpeakerPcmRingBuffer({
    maxDurationMs: 5_000,
    sampleRate: 16000,
  });
  ring.pushPcm(makeConstantPcm16(500, 1000), {
    telemetry: makeTelemetry({ sileroSpeechProb: 0.42 }),
  });
  ring.pushPcm(makeConstantPcm16(500, 2000), {
    telemetry: makeTelemetry({ sileroSpeechProb: 0.2 }),
  });

  const extracted = ring.extractCleanRange(0, 1000);
  assert.equal(extracted.durationMs, 500);
  assert.equal(extracted.telemetryFrameCount, 1);
  assert.equal(extracted.pcm.readInt16LE(0), 1000);
});

test('-46 dBFS far-side speaker boosted +12 dB survives KPA2 gain inversion and is accepted by tracker, registry, and YIN pitch', () => {
  const sampleRate = 16000;
  // -46 dBFS RMS (~0.0050): above the 0.0035 floor but below the old 0.008 floor.
  const physical = synthVoicedPcm16(120, 1000, sampleRate, 0.01);
  const physicalRms = pcm16Rms(physical);
  assert.ok(physicalRms > 0.004 && physicalRms < 0.008);
  const levelerGainDb = 12;
  const leveled = scalePcm16(
    physical,
    10 ** (levelerGainDb / 20)
  );
  const ring = new SpeakerPcmRingBuffer({
    maxDurationMs: 5_000,
    sampleRate,
  });
  ring.pushPcm(leveled, {
    telemetry: makeTelemetry({
      sileroSpeechProb: 0.42,
      levelerGainDb,
    }),
  });

  const extracted = ring.extractCleanRange(0, 1000);
  assert.equal(extracted.durationMs, 1000);
  assert.ok(extracted.physicalRms !== undefined);
  assert.ok(
    Math.abs(extracted.physicalRms - physicalRms) / physicalRms < 0.02,
    `Expected inverted RMS ~${physicalRms}, got ${extracted.physicalRms}`
  );
  assert.ok(extracted.physicalRms >= 0.0035 && extracted.physicalRms < 0.008);

  const pitchHz = estimateSpeakerPitchHz(extracted.pcm, sampleRate);
  assert.ok(
    pitchHz !== null && Math.abs(pitchHz - 120) < 3,
    `Expected ~120Hz, got ${pitchHz}`
  );

  const registry = new GatheringSpeakerRegistry({ cloneMinSpeechMs: 900 });
  const speech = registry.recordSpeakerSpeech(
    'far-1',
    extracted.pcm,
    sampleRate
  );
  assert.equal(Math.round(speech.profile.speechDurationMs), 1000);
  assert.equal(speech.profile.gender, 'male');
  assert.ok(
    speech.profile.estimatedPitchHz !== undefined &&
      Math.abs(speech.profile.estimatedPitchHz - 120) < 3
  );
  assert.equal(speech.readyForClone, true);
  assert.ok(speech.enrollmentPcm);
  assert.ok(
    Math.abs(pcm16Rms(speech.enrollmentPcm) - physicalRms) / physicalRms < 0.02
  );

  const tracker = new FaceToFaceVoiceCloneTracker({ cloneMinSpeechMs: 900 });
  const clone = tracker.recordSpeech(
    'f2f-partner',
    extracted.pcm,
    sampleRate
  );
  assert.equal(clone.readyForClone, true);
  assert.equal(clone.enrollmentPcm?.byteLength, 1000 * 32);
  assert.ok(clone.enrollmentPcm);
  assert.ok(
    Math.abs(pcm16Rms(clone.enrollmentPcm) - physicalRms) / physicalRms < 0.02
  );
});
