import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_AMERICAN_SONIOX_FEMALE_VOICES,
  DEFAULT_AMERICAN_SONIOX_MALE_VOICES,
  DEFAULT_AMERICAN_SONIOX_NEUTRAL_VOICES,
  FaceToFacePresetVoiceMatcher,
  SONIOX_PRESET_VOICE_CATALOG,
  extractVoiceAcousticProfile,
  extractVoiceAcousticProfileFromWav,
  matchSonioxPresetVoice,
  resolveDefaultAmericanSonioxVoice,
  resolveStarterMatchedSonioxVoice,
  type VoiceAcousticProfile,
} from './sonioxVoiceMatcher.ts';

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
    const raw =
      0.65 * Math.sin(2 * Math.PI * freqHz * t) +
      0.25 * Math.sin(2 * Math.PI * 2 * freqHz * t) +
      0.1 * Math.sin(2 * Math.PI * 3 * freqHz * t);
    const val = Math.max(-1, Math.min(1, raw * amplitude));
    buf.writeInt16LE(Math.round(val * 32767), i * 2);
  }
  return buf;
}

function buildWavFromPcm16(
  pcm: Buffer,
  sampleRate: number,
  channels: 1 | 2 = 1
): Buffer {
  const dataBytes = pcm.byteLength;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataBytes, 40);
  return Buffer.concat([header, pcm]);
}

function profile(overrides: Partial<VoiceAcousticProfile>): VoiceAcousticProfile {
  return {
    medianPitchHz: 120,
    pitchSpreadSemitones: 0.4,
    voicedRms: 0.1,
    voicedRatio: 0.75,
    spectralBrightness: 500,
    voicedDurationMs: 2000,
    ...overrides,
  };
}

test('verified Soniox preset catalog, American default pools, and default gender voices', () => {
  assert.equal(SONIOX_PRESET_VOICE_CATALOG.length, 38);
  const ids = SONIOX_PRESET_VOICE_CATALOG.map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length, 'catalog voice IDs must be unique');
  assert.equal(ids.includes('Budi'), false, 'creepy elderly Budi voice must be removed');
  for (const entry of SONIOX_PRESET_VOICE_CATALOG) {
    assert.ok(entry.id.length > 0);
    assert.ok(entry.gender === 'male' || entry.gender === 'female');
    assert.ok(
      entry.accent === 'southeast_asian' ||
        entry.accent === 'european' ||
        entry.accent === 'american'
    );
    assert.ok(
      entry.pitchBand === 'low' ||
        entry.pitchBand === 'mid' ||
        entry.pitchBand === 'high'
    );
    assert.ok(
      entry.energy === 'calm' ||
        entry.energy === 'balanced' ||
        entry.energy === 'bright'
    );
    assert.ok(
      entry.age === 'young' ||
        entry.age === 'middle_aged' ||
        entry.age === 'old'
    );
  }
  // Shared accent voice IDs live only in their real Soniox accent pool.
  for (const sharedId of ['Bryce', 'Hazel', 'Nora']) {
    const entries = SONIOX_PRESET_VOICE_CATALOG.filter((e) => e.id === sharedId);
    assert.equal(entries.length, 1, `${sharedId} must appear once`);
    assert.equal(entries[0]?.accent, 'american');
  }
  // Replaced European slots use real live-verified European Soniox voices.
  for (const replacementId of ['Florian', 'Elodie', 'Carmen']) {
    const entry = SONIOX_PRESET_VOICE_CATALOG.find((e) => e.id === replacementId);
    assert.ok(entry, `Expected replacement voice ${replacementId}`);
    assert.equal(entry?.accent, 'european');
    assert.ok(entry?.description && entry.description.length > 20);
  }

  assert.deepEqual(
    [...DEFAULT_AMERICAN_SONIOX_MALE_VOICES],
    ['Adrian', 'Logan', 'Reid', 'Bryce', 'Shane', 'Nathan']
  );
  assert.deepEqual(
    [...DEFAULT_AMERICAN_SONIOX_FEMALE_VOICES],
    ['Grace', 'Brooke', 'Hazel', 'Iris', 'Nora', 'Juliet']
  );
  assert.deepEqual(
    [...DEFAULT_AMERICAN_SONIOX_NEUTRAL_VOICES],
    ['Grace', 'Adrian', 'Brooke', 'Logan', 'Hazel', 'Reid']
  );

  assert.equal(resolveDefaultAmericanSonioxVoice('male'), 'Adrian');
  assert.equal(resolveDefaultAmericanSonioxVoice('female'), 'Grace');
  assert.equal(resolveDefaultAmericanSonioxVoice('neutral'), 'Grace');
});

test('resolveStarterMatchedSonioxVoice selects accented starters per source language and gender', () => {
  assert.equal(resolveStarterMatchedSonioxVoice('male', 'th'), 'Bayu');
  assert.equal(resolveStarterMatchedSonioxVoice('female', 'th'), 'Huong');
  assert.equal(resolveStarterMatchedSonioxVoice('neutral', 'th'), 'Linh');
  assert.equal(resolveStarterMatchedSonioxVoice('male', 'et'), 'Tobias');
  assert.equal(resolveStarterMatchedSonioxVoice('female', 'et'), 'Annika');
  assert.equal(resolveStarterMatchedSonioxVoice('neutral', 'et'), 'Annika');
  assert.equal(resolveStarterMatchedSonioxVoice('male', 'en'), 'Adrian');
  assert.equal(resolveStarterMatchedSonioxVoice('female', 'en'), 'Hazel');
  assert.equal(resolveStarterMatchedSonioxVoice('neutral', 'en'), 'Grace');
  assert.equal(resolveStarterMatchedSonioxVoice('male'), 'Adrian');
  assert.equal(resolveStarterMatchedSonioxVoice('female'), 'Hazel');
  assert.equal(resolveStarterMatchedSonioxVoice('neutral'), 'Grace');
});

test('matchSonioxPresetVoice without acoustics returns starter presets and respects exclusions', () => {
  const thMale = matchSonioxPresetVoice({ gender: 'male', sourceLang: 'th' });
  assert.equal(thMale.voiceId, 'Bayu');
  assert.equal(thMale.accent, 'southeast_asian');
  assert.equal(thMale.inferredGender, 'male');

  const etFemale = matchSonioxPresetVoice({ gender: 'female', sourceLang: 'et' });
  assert.equal(etFemale.voiceId, 'Annika');
  assert.equal(etFemale.accent, 'european');

  const enNeutral = matchSonioxPresetVoice({ gender: 'neutral', sourceLang: 'en' });
  assert.equal(enNeutral.voiceId, 'Grace');
  assert.equal(enNeutral.accent, 'american');

  const excludedStarter = matchSonioxPresetVoice({
    gender: 'male',
    sourceLang: 'th',
    excludeVoices: ['Bayu'],
  });
  assert.notEqual(excludedStarter.voiceId, 'Bayu');
  assert.equal(excludedStarter.accent, 'southeast_asian');
});

test('matchSonioxPresetVoice scores pitch band, energy, neutral inference, age preference, and exclusions', () => {
  // Thai male, low pitch + calm energy -> Bayu (middle-aged, never an elderly voice)
  const thMaleLowCalm = matchSonioxPresetVoice({
    gender: 'male',
    sourceLang: 'th',
    acoustics: profile({
      medianPitchHz: 105,
      pitchSpreadSemitones: 0.4,
      spectralBrightness: 500,
    }),
  });
  assert.equal(thMaleLowCalm.voiceId, 'Bayu');
  assert.equal(thMaleLowCalm.pitchBand, 'low');
  assert.equal(thMaleLowCalm.energy, 'calm');

  // < 100 Hz low/calm still selects the calm mid-aged Bayu, never an age='old' voice
  const thMaleVeryLow = matchSonioxPresetVoice({
    gender: 'male',
    sourceLang: 'th',
    acoustics: profile({
      medianPitchHz: 90,
      pitchSpreadSemitones: 0.4,
      spectralBrightness: 500,
    }),
  });
  assert.equal(thMaleVeryLow.voiceId, 'Bayu');
  assert.notEqual(
    SONIOX_PRESET_VOICE_CATALOG.find((e) => e.id === thMaleVeryLow.voiceId)?.age,
    'old'
  );

  // Thai male high pitch + bright energy -> Rizky (catalog first); excluding Rizky -> Aiman
  const thMaleHighBright = matchSonioxPresetVoice({
    gender: 'male',
    sourceLang: 'th',
    acoustics: profile({
      medianPitchHz: 190,
      pitchSpreadSemitones: 3.5,
      spectralBrightness: 2400,
      voicedRatio: 0.7,
    }),
  });
  assert.equal(thMaleHighBright.voiceId, 'Rizky');
  assert.equal(thMaleHighBright.pitchBand, 'high');
  assert.equal(thMaleHighBright.energy, 'bright');

  const distinct = matchSonioxPresetVoice({
    gender: 'male',
    sourceLang: 'th',
    acoustics: profile({
      medianPitchHz: 190,
      pitchSpreadSemitones: 3.5,
      spectralBrightness: 2400,
      voicedRatio: 0.7,
    }),
    excludeVoices: ['Rizky'],
  });
  assert.equal(distinct.voiceId, 'Aiman');

  // Excluding entire top-scoring class still returns a deterministic non-excluded voice
  const excludedMany = matchSonioxPresetVoice({
    gender: 'male',
    sourceLang: 'th',
    acoustics: profile({ medianPitchHz: 190 }),
    excludeVoices: new Set(['Rizky', 'Aiman']),
  });
  assert.ok(excludedMany.voiceId !== 'Rizky' && excludedMany.voiceId !== 'Aiman');

  // Neutral gender infers male from low pitch, female from high pitch
  const neutralLow = matchSonioxPresetVoice({
    gender: 'neutral',
    sourceLang: 'en',
    acoustics: profile({ medianPitchHz: 110 }),
  });
  assert.equal(neutralLow.inferredGender, 'male');
  assert.equal(neutralLow.accent, 'american');
  assert.ok(
    SONIOX_PRESET_VOICE_CATALOG.some(
      (entry) =>
        entry.id === neutralLow.voiceId && entry.gender === 'male'
    )
  );

  const neutralHigh = matchSonioxPresetVoice({
    gender: 'neutral',
    sourceLang: 'en',
    acoustics: profile({ medianPitchHz: 230 }),
  });
  assert.equal(neutralHigh.inferredGender, 'female');
  assert.ok(
    SONIOX_PRESET_VOICE_CATALOG.some(
      (entry) =>
        entry.id === neutralHigh.voiceId && entry.gender === 'female'
    )
  );

  // Female pitch bands + energy: low calm American -> Juliet, high bright -> Nora
  const enFemaleLowCalm = matchSonioxPresetVoice({
    gender: 'female',
    sourceLang: 'en',
    acoustics: profile({
      medianPitchHz: 180,
      pitchSpreadSemitones: 0.3,
      spectralBrightness: 450,
    }),
  });
  assert.equal(enFemaleLowCalm.voiceId, 'Juliet');
  assert.equal(enFemaleLowCalm.pitchBand, 'low');

  const enFemaleHighBright = matchSonioxPresetVoice({
    gender: 'female',
    sourceLang: 'en',
    acoustics: profile({
      medianPitchHz: 240,
      pitchSpreadSemitones: 3.2,
      spectralBrightness: 2300,
    }),
  });
  assert.equal(enFemaleHighBright.voiceId, 'Nora');
  assert.equal(enFemaleHighBright.pitchBand, 'high');
  assert.equal(enFemaleHighBright.energy, 'bright');

  // Estonian accent pool: mid + balanced male -> Tobias; excluded -> Marek
  const etMaleMidBalanced = matchSonioxPresetVoice({
    gender: 'male',
    sourceLang: 'et',
    acoustics: profile({
      medianPitchHz: 125,
      pitchSpreadSemitones: 1.4,
      spectralBrightness: 900,
    }),
  });
  assert.equal(etMaleMidBalanced.voiceId, 'Tobias');
  assert.equal(etMaleMidBalanced.energy, 'balanced');
  const etMaleNext = matchSonioxPresetVoice({
    gender: 'male',
    sourceLang: 'et',
    acoustics: profile({
      medianPitchHz: 125,
      pitchSpreadSemitones: 1.4,
      spectralBrightness: 900,
    }),
    excludeVoices: ['Tobias'],
  });
  assert.equal(etMaleNext.voiceId, 'Marek');
});

test('extractVoiceAcousticProfile measures voiced F0, spread, RMS, ratio, brightness, and duration', () => {
  const pcm = synthVoicedPcm16(115, 500, 16000);
  const result = extractVoiceAcousticProfile(pcm, 16000);
  assert.ok(result);
  assert.ok(
    Math.abs(result.medianPitchHz - 115) < 4,
    `expected ~115Hz got ${result.medianPitchHz}`
  );
  assert.ok(result.pitchSpreadSemitones < 1);
  assert.ok(result.voicedRms > 0.01);
  assert.ok(result.voicedRatio > 0.8);
  assert.ok(result.spectralBrightness > 100);
  assert.ok(result.spectralBrightness <= 8000);
  assert.ok(result.voicedDurationMs > 400);

  // Frequency glide increases pitch spread (IQR semitones)
  const glide = Buffer.alloc(16000 * 2 * 0.5);
  const rate = 16000;
  let phase = 0;
  for (let i = 0; i < rate * 0.5; i++) {
    const t = i / (rate * 0.5);
    const freq = 120 + 100 * t;
    phase += (2 * Math.PI * freq) / rate;
    const val = Math.sin(phase) * 0.35;
    glide.writeInt16LE(Math.round(val * 32767), i * 2);
  }
  const glideProfile = extractVoiceAcousticProfile(glide, 16000);
  assert.ok(glideProfile);
  assert.ok(glideProfile.pitchSpreadSemitones > 2);

  // Silence, noise, and sub-frame buffers return null
  assert.equal(extractVoiceAcousticProfile(Buffer.alloc(32000), 16000), null);
  assert.equal(
    extractVoiceAcousticProfile(synthVoicedPcm16(115, 40, 16000), 16000),
    null
  );
  assert.equal(extractVoiceAcousticProfile(Buffer.alloc(100), 16000), null);
  assert.equal(extractVoiceAcousticProfile(pcm, 0), null);

  // Non-zero byteOffset Uint8Array works
  const padded = Buffer.concat([
    Buffer.alloc(12),
    synthVoicedPcm16(130, 300, 16000),
  ]);
  const sub = new Uint8Array(
    padded.buffer,
    padded.byteOffset + 12,
    padded.byteLength - 12
  );
  const subProfile = extractVoiceAcousticProfile(sub, 16000);
  assert.ok(subProfile);
  assert.ok(Math.abs(subProfile.medianPitchHz - 130) < 4);
});

test('extractVoiceAcousticProfileFromWav parses mono and stereo PCM16 and rejects corrupt buffers', () => {
  const monoPcm = synthVoicedPcm16(130, 400, 16000);
  const wav = buildWavFromPcm16(monoPcm, 16000, 1);
  const fromWav = extractVoiceAcousticProfileFromWav(wav);
  const direct = extractVoiceAcousticProfile(monoPcm, 16000);
  assert.ok(fromWav && direct);
  assert.ok(Math.abs(fromWav.medianPitchHz - direct.medianPitchHz) < 0.5);
  assert.ok(
    Math.abs(fromWav.spectralBrightness - direct.spectralBrightness) < 0.5
  );

  // Stereo downmix to mono
  const mono = synthVoicedPcm16(210, 400, 16000);
  const frames = mono.byteLength / 2;
  const stereo = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    const sample = mono.readInt16LE(i * 2);
    stereo.writeInt16LE(sample, i * 4);
    stereo.writeInt16LE(sample, i * 4 + 2);
  }
  const stereoWav = buildWavFromPcm16(stereo, 16000, 2);
  const fromStereo = extractVoiceAcousticProfileFromWav(stereoWav);
  assert.ok(fromStereo);
  assert.ok(Math.abs(fromStereo.medianPitchHz - 210) < 5);

  // WAV with extra LIST chunk before fmt/data is scanned safely
  const fmtAndData = wav.subarray(12);
  const listChunk = Buffer.alloc(8 + 4);
  listChunk.write('LIST', 0, 'ascii');
  listChunk.writeUInt32LE(4, 4);
  listChunk.write('INFO', 8, 'ascii');
  const withListHeader = Buffer.alloc(12);
  withListHeader.write('RIFF', 0, 'ascii');
  withListHeader.writeUInt32LE(4 + listChunk.byteLength + fmtAndData.byteLength, 4);
  withListHeader.write('WAVE', 8, 'ascii');
  const withList = Buffer.concat([withListHeader, listChunk, fmtAndData]);
  const fromList = extractVoiceAcousticProfileFromWav(withList);
  assert.ok(fromList);
  assert.ok(Math.abs(fromList.medianPitchHz - 130) < 1);

  // WAVE_FORMAT_EXTENSIBLE (0xFFFE) with PCM subformat GUID parses successfully.
  const extPcm = synthVoicedPcm16(140, 400, 16000);
  const extDataBytes = extPcm.byteLength;
  const extHeader = Buffer.alloc(12 + 8 + 40 + 8);
  extHeader.write('RIFF', 0, 'ascii');
  extHeader.writeUInt32LE(extHeader.length - 8 + extDataBytes, 4);
  extHeader.write('WAVE', 8, 'ascii');
  extHeader.write('fmt ', 12, 'ascii');
  extHeader.writeUInt32LE(40, 16);
  const fmtStart = 20;
  extHeader.writeUInt16LE(0xfffe, fmtStart); // WAVE_FORMAT_EXTENSIBLE
  extHeader.writeUInt16LE(1, fmtStart + 2); // mono
  extHeader.writeUInt32LE(16000, fmtStart + 4);
  extHeader.writeUInt32LE(16000 * 2, fmtStart + 8);
  extHeader.writeUInt16LE(2, fmtStart + 12);
  extHeader.writeUInt16LE(16, fmtStart + 14);
  extHeader.writeUInt16LE(22, fmtStart + 16); // cbSize
  extHeader.writeUInt16LE(16, fmtStart + 18); // valid bits
  extHeader.writeUInt32LE(0x4, fmtStart + 20); // channel mask
  Buffer.from('0100000000001000800000aa00389b71', 'hex').copy(
    extHeader,
    fmtStart + 24
  );
  extHeader.write('data', fmtStart + 40, 'ascii');
  extHeader.writeUInt32LE(extDataBytes, fmtStart + 44);
  const extensibleWav = Buffer.concat([extHeader, extPcm]);
  const fromExtensible = extractVoiceAcousticProfileFromWav(extensibleWav);
  assert.ok(fromExtensible);
  assert.ok(Math.abs(fromExtensible.medianPitchHz - 140) < 5);

  // Non-PCM extensible subformat GUID (IEEE float) is rejected.
  const floatWav = Buffer.from(extensibleWav);
  Buffer.from('0300000000001000800000aa00389b71', 'hex').copy(
    floatWav,
    fmtStart + 24
  );
  assert.equal(extractVoiceAcousticProfileFromWav(floatWav), null);

  assert.equal(extractVoiceAcousticProfileFromWav(Buffer.alloc(0)), null);
  assert.equal(extractVoiceAcousticProfileFromWav(Buffer.from('NOTWAV')), null);
  assert.equal(
    extractVoiceAcousticProfileFromWav(Buffer.alloc(100, 0x41)),
    null
  );
  const truncated = wav.subarray(0, 20);
  assert.equal(extractVoiceAcousticProfileFromWav(truncated), null);
});

test('FaceToFacePresetVoiceMatcher locks distinct preset voices once enough speech is recorded and clears PCM', () => {
  const matcher = new FaceToFacePresetVoiceMatcher();
  const male = synthVoicedPcm16(120, 1000, 16000);
  const female = synthVoicedPcm16(225, 1000, 16000);

  // Silence / noise below speech threshold is ignored
  const silent = matcher.recordSpeech('f2f-partner', Buffer.alloc(16000 * 2), 16000, {
    gender: 'male',
    sourceLang: 'en',
  });
  assert.equal(silent.newlyMatched, false);
  assert.equal(matcher.getMatchedVoice('f2f-partner'), undefined);

  // 1000 ms is below 1800 ms threshold -> not yet matched
  const first = matcher.recordSpeech('f2f-partner', male, 16000, {
    gender: 'male',
    sourceLang: 'en',
  });
  assert.equal(first.newlyMatched, false);
  assert.equal(matcher.getMatchedVoice('f2f-partner'), undefined);

  // Another 1000 ms -> 2000 ms >= 1800 ms -> locks an American male preset voice
  const second = matcher.recordSpeech('f2f-partner', male, 16000, {
    gender: 'male',
    sourceLang: 'en',
  });
  assert.equal(second.newlyMatched, true);
  assert.ok(second.voiceId);
  assert.ok(second.profile);
  assert.ok(Math.abs(second.profile.medianPitchHz - 120) < 5);
  assert.ok(
    SONIOX_PRESET_VOICE_CATALOG.some(
      (entry) =>
        entry.id === second.voiceId &&
        entry.gender === 'male' &&
        entry.accent === 'american'
    )
  );
  assert.equal(matcher.getMatchedVoice('f2f-partner'), second.voiceId);

  // Locked for the session; subsequent speech is ignored and never flips
  const afterLock = matcher.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(95, 3000, 16000),
    16000,
    { gender: 'male', sourceLang: 'en' }
  );
  assert.equal(afterLock.newlyMatched, false);
  assert.equal(matcher.getMatchedVoice('f2f-partner'), second.voiceId);

  // Second slot locks its own voice and excludes the partner slot's locked voice
  const thFirst = matcher.recordSpeech('f2f-th', female, 16000, {
    gender: 'female',
    sourceLang: 'th',
  });
  assert.equal(thFirst.newlyMatched, false);
  const thSecond = matcher.recordSpeech('f2f-th', female, 16000, {
    gender: 'female',
    sourceLang: 'th',
  });
  assert.equal(thSecond.newlyMatched, true);
  assert.ok(thSecond.voiceId);
  assert.notEqual(thSecond.voiceId, second.voiceId);
  assert.equal(matcher.getMatchedVoice('f2f-th'), thSecond.voiceId);

  // clear() resets both slots
  matcher.clear();
  assert.equal(matcher.getMatchedVoice('f2f-partner'), undefined);
  assert.equal(matcher.getMatchedVoice('f2f-th'), undefined);

  // Configurable threshold and accent selection
  const fastMatcher = new FaceToFacePresetVoiceMatcher({ matchMinSpeechMs: 500 });
  const matched = fastMatcher.recordSpeech('f2f-th', male, 16000, {
    gender: 'male',
    sourceLang: 'th',
  });
  assert.equal(matched.newlyMatched, true);
  assert.ok(
    SONIOX_PRESET_VOICE_CATALOG.some(
      (entry) =>
        entry.id === matched.voiceId &&
        entry.gender === 'male' &&
        entry.accent === 'southeast_asian'
    )
  );

  // Unvoiced/noisy speech that passes RMS speech-bearing gate but produces no acoustic
  // profile (or <400ms voiced) must NEVER permanently lock a voice; once buffer caps,
  // the oldest half is trimmed so later real voiced speech can still match.
  const noiseMatcher = new FaceToFacePresetVoiceMatcher({
    matchMinSpeechMs: 500,
    maxBufferedAudioMs: 2000,
  });
  const noise = Buffer.alloc(16000 * 2);
  let seed = 0x12345678;
  for (let i = 0; i < 16000; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const sample = (((seed >>> 8) & 0xffffff) / 0x7fffff - 1) * 0.05;
    noise.writeInt16LE(Math.round(sample * 32767), i * 2);
  }
  const noiseChunk = noise; // 1000ms of broadband noise
  const noisyFirst = noiseMatcher.recordSpeech('f2f-partner', noiseChunk, 16000, {
    gender: 'male',
    sourceLang: 'en',
  });
  assert.equal(noisyFirst.newlyMatched, false);
  assert.equal(noiseMatcher.getMatchedVoice('f2f-partner'), undefined);
  const noisySecond = noiseMatcher.recordSpeech('f2f-partner', noiseChunk, 16000, {
    gender: 'male',
    sourceLang: 'en',
  });
  assert.equal(noisySecond.newlyMatched, false);
  assert.equal(noiseMatcher.getMatchedVoice('f2f-partner'), undefined);
  // After noise fills the cap, real voiced speech retries and locks a matching voice.
  const voicedAfterNoise = noiseMatcher.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(120, 1000, 16000),
    16000,
    { gender: 'male', sourceLang: 'en' }
  );
  assert.equal(voicedAfterNoise.newlyMatched, true);
  assert.ok(voicedAfterNoise.voiceId);
  assert.equal(noiseMatcher.getMatchedVoice('f2f-partner'), voicedAfterNoise.voiceId);

  // Long single chunk > 6000ms still matches from the capped buffer
  const capMatcher = new FaceToFacePresetVoiceMatcher();
  const capped = capMatcher.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(140, 8000, 16000),
    16000,
    { gender: 'male', sourceLang: 'en' }
  );
  assert.equal(capped.newlyMatched, true);
  assert.ok(capped.voiceId);
  assert.ok(capped.profile && capped.profile.voicedDurationMs <= 6600);
});
