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
  type MatchedSonioxPresetVoice,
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

function scalePcm16(pcm: Buffer, gain: number): Buffer {
  const sampleCount = Math.floor(pcm.byteLength / 2);
  const out = Buffer.allocUnsafe(pcm.byteLength);
  for (let i = 0; i < sampleCount; i++) {
    const scaled = Math.round(pcm.readInt16LE(i * 2) * gain);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, scaled)), i * 2);
  }
  return out;
}

function buildWavFromPcm16(
  pcm: Buffer,
  sampleRate: number,
  channels: 1 | 2 = 1,
  options: { dataBeforeFmt?: boolean; declaredDataSize?: number } = {}
): Buffer {
  const dataBytes = pcm.byteLength;
  const declaredDataSize = options.declaredDataSize ?? dataBytes;

  const fmtChunk = Buffer.alloc(24);
  fmtChunk.write('fmt ', 0, 'ascii');
  fmtChunk.writeUInt32LE(16, 4);
  fmtChunk.writeUInt16LE(1, 8); // PCM
  fmtChunk.writeUInt16LE(channels, 10);
  fmtChunk.writeUInt32LE(sampleRate, 12);
  fmtChunk.writeUInt32LE(sampleRate * channels * 2, 16);
  fmtChunk.writeUInt16LE(channels * 2, 20);
  fmtChunk.writeUInt16LE(16, 22);

  const dataChunk = Buffer.alloc(8 + dataBytes);
  dataChunk.write('data', 0, 'ascii');
  dataChunk.writeUInt32LE(declaredDataSize, 4);
  pcm.copy(dataChunk, 8);

  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(4 + fmtChunk.length + dataChunk.length, 4);
  header.write('WAVE', 8, 'ascii');
  const chunks = options.dataBeforeFmt
    ? [dataChunk, fmtChunk]
    : [fmtChunk, dataChunk];
  return Buffer.concat([header, ...chunks]);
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

function vmChunk(id: string, body: Buffer, declaredSize = body.length): Buffer {
  const header = Buffer.alloc(8);
  header.write(id, 0, 'ascii');
  header.writeUInt32LE(declaredSize, 4);
  const pad = declaredSize % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0);
  return Buffer.concat([header, body, pad]);
}

function vmRiff(...chunks: Buffer[]): Buffer {
  const payload = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(4 + payload.length, 4);
  header.write('WAVE', 8, 'ascii');
  return Buffer.concat([header, payload]);
}

function vmFmtBody(
  sampleRate: number,
  channels = 1,
  bits = 16,
  format = 1
): Buffer {
  const body = Buffer.alloc(16);
  body.writeUInt16LE(format, 0);
  body.writeUInt16LE(channels, 2);
  body.writeUInt32LE(sampleRate, 4);
  body.writeUInt32LE(sampleRate * channels * 2, 8);
  body.writeUInt16LE(channels * 2, 12);
  body.writeUInt16LE(bits, 14);
  return body;
}

function vmExtensibleFmtBody(params: {
  sampleRate: number;
  channels: number;
  bits: number;
  size?: number;
  subformatHex?: string;
}): Buffer {
  const size = params.size ?? 40;
  const body = Buffer.alloc(size);
  if (size >= 16) {
    body.writeUInt16LE(0xfffe, 0);
    body.writeUInt16LE(params.channels, 2);
    body.writeUInt32LE(params.sampleRate, 4);
    body.writeUInt32LE(params.sampleRate * Math.max(1, params.channels) * 2, 8);
    body.writeUInt16LE(Math.max(2, params.channels * 2), 12);
    body.writeUInt16LE(params.bits, 14);
  }
  if (size >= 18) body.writeUInt16LE(22, 16);
  if (size >= 20) body.writeUInt16LE(params.bits, 18);
  if (size >= 24) body.writeUInt32LE(0x4, 20);
  if (size >= 40) {
    Buffer.from(
      params.subformatHex ?? '0100000000001000800000aa00389b71',
      'hex'
    ).copy(body, 24);
  }
  return body;
}

function makeStereoFromMono(mono: Buffer): Buffer {
  const frames = mono.byteLength / 2;
  const stereo = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    const sample = mono.readInt16LE(i * 2);
    stereo.writeInt16LE(sample, i * 4);
    stereo.writeInt16LE(sample, i * 4 + 2);
  }
  return stereo;
}

test('extractVoiceAcousticProfileFromWav handles out-of-order, truncated, odd, stereo-partial, and extensible invalid WAVs', () => {
  const pcm400 = synthVoicedPcm16(130, 400, 16000);
  const baseProfile = extractVoiceAcousticProfile(pcm400, 16000);
  assert.ok(baseProfile);

  // data-before-fmt returns null (scanner breaks on first data chunk before fmt is seen)
  const dataFirstWav = buildWavFromPcm16(pcm400, 16000, 1, {
    dataBeforeFmt: true,
  });
  assert.equal(extractVoiceAcousticProfileFromWav(dataFirstWav), null);

  // fmt chunk declaring <16 bytes is rejected even though the total buffer is >=44 bytes
  const shortFmtWav = vmRiff(
    vmChunk('fmt ', vmFmtBody(16000), 8),
    vmChunk('data', pcm400)
  );
  assert.equal(extractVoiceAcousticProfileFromWav(shortFmtWav), null);

  // fmt chunk placed near the end with fewer than 16 physically available bytes -> null
  const lateShortFmtWav = vmRiff(
    vmChunk('JUNK', Buffer.alloc(20, 1)),
    Buffer.concat([
      Buffer.from('fmt ', 'ascii'),
      Buffer.from([16, 0, 0, 0]),
      Buffer.alloc(6, 0),
    ])
  );
  assert.equal(extractVoiceAcousticProfileFromWav(lateShortFmtWav), null);

  // data chunk declaring huge size uses all available truncated bytes (even-aligned)
  const truncatedHugeDataWav = buildWavFromPcm16(pcm400, 16000, 1, {
    declaredDataSize: 999999,
  });
  const fromHugeData = extractVoiceAcousticProfileFromWav(truncatedHugeDataWav);
  assert.deepEqual(fromHugeData, baseProfile);

  // Truncated data body of 1 byte (<2) returns null
  const oneByteDataWav = vmRiff(
    vmChunk('fmt ', vmFmtBody(16000)),
    Buffer.concat([Buffer.from('data', 'ascii'), Buffer.from([1, 0, 0, 0, 0x7f])])
  );
  assert.equal(extractVoiceAcousticProfileFromWav(oneByteDataWav), null);

  // Odd data byte count trims the final byte and matches the even-length profile
  const oddDataWav = vmRiff(
    vmChunk('fmt ', vmFmtBody(16000)),
    vmChunk('data', Buffer.concat([pcm400, Buffer.from([0x7f])]))
  );
  assert.deepEqual(extractVoiceAcousticProfileFromWav(oddDataWav), baseProfile);

  // Stereo with an extra half-frame (2 bytes) ignores the trailing partial frame
  const mono440 = synthVoicedPcm16(210, 400, 16000);
  const stereoBase = makeStereoFromMono(mono440);
  const stereoProfile = extractVoiceAcousticProfileFromWav(
    vmRiff(vmChunk('fmt ', vmFmtBody(16000, 2)), vmChunk('data', stereoBase))
  );
  const stereoOddHalf = extractVoiceAcousticProfileFromWav(
    vmRiff(
      vmChunk('fmt ', vmFmtBody(16000, 2)),
      vmChunk('data', Buffer.concat([stereoBase, Buffer.from([0x11, 0x22])]))
    )
  );
  assert.ok(stereoProfile);
  assert.deepEqual(stereoOddHalf, stereoProfile);
  // Stereo data with less than one full frame (2 bytes) -> frameCount 0 -> null
  assert.equal(
    extractVoiceAcousticProfileFromWav(
      vmRiff(vmChunk('fmt ', vmFmtBody(16000, 2)), vmChunk('data', Buffer.from([1, 2])))
    ),
    null
  );

  // WAVE_FORMAT_EXTENSIBLE invalid channels/bits or too-short extensible fmt -> null
  for (const bad of [
    { channels: 0, bits: 16 },
    { channels: 3, bits: 16 },
    { channels: 1, bits: 8 },
    { channels: 1, bits: 24 },
    { channels: 2, bits: 24 },
  ]) {
    const badExt = vmRiff(
      vmChunk(
        'fmt ',
        vmExtensibleFmtBody({
          sampleRate: 16000,
          channels: bad.channels,
          bits: bad.bits,
        })
      ),
      vmChunk('data', pcm400)
    );
    assert.equal(
      extractVoiceAcousticProfileFromWav(badExt),
      null,
      `expected null for extensible channels=${bad.channels} bits=${bad.bits}`
    );
  }
  const shortExtensible = vmRiff(
    vmChunk(
      'fmt ',
      vmExtensibleFmtBody({ sampleRate: 16000, channels: 1, bits: 16, size: 24 })
    ),
    vmChunk('data', pcm400)
  );
  assert.equal(extractVoiceAcousticProfileFromWav(shortExtensible), null);

  // Non-extensible invalid channel count / bit depth / sample rate / format -> null
  for (const badFmt of [
    vmFmtBody(16000, 0, 16, 1),
    vmFmtBody(16000, 3, 16, 1),
    vmFmtBody(16000, 1, 8, 1),
    vmFmtBody(16000, 1, 24, 1),
    vmFmtBody(3999, 1, 16, 1),
    vmFmtBody(16000, 1, 16, 3),
  ]) {
    const wav = vmRiff(vmChunk('fmt ', badFmt), vmChunk('data', pcm400));
    assert.equal(extractVoiceAcousticProfileFromWav(wav), null);
  }
});

test('extractVoiceAcousticProfileFromWav scans unknown padded chunks, breaks on zero-size chunks, and uses last fmt/first data', () => {
  const pcm = synthVoicedPcm16(140, 400, 16000);
  const expected = extractVoiceAcousticProfile(pcm, 16000);
  assert.ok(expected);

  // Odd-sized unknown chunk before fmt/data is skipped with padding
  const paddedChunkWav = vmRiff(
    vmChunk('JUNK', Buffer.from('abcde'), 5),
    vmChunk('fmt ', vmFmtBody(16000)),
    vmChunk('data', pcm)
  );
  const paddedProfile = extractVoiceAcousticProfileFromWav(paddedChunkWav);
  assert.deepEqual(paddedProfile, expected);

  // Zero-size unknown chunk hits advance <= 0 guard and stops scan before fmt/data
  const zeroChunkWav = vmRiff(
    vmChunk('ZERO', Buffer.alloc(0), 0),
    vmChunk('fmt ', vmFmtBody(16000)),
    vmChunk('data', pcm)
  );
  assert.equal(extractVoiceAcousticProfileFromWav(zeroChunkWav), null);

  // Multiple fmt chunks: later fmt overrides sample rate/channels/bits
  const pcm8k = synthVoicedPcm16(130, 400, 8000);
  const multiFmtWav = vmRiff(
    vmChunk('fmt ', vmFmtBody(16000)),
    vmChunk('fmt ', vmFmtBody(8000)),
    vmChunk('data', pcm8k)
  );
  const multiFmtProfile = extractVoiceAcousticProfileFromWav(multiFmtWav);
  assert.ok(multiFmtProfile);
  assert.ok(Math.abs(multiFmtProfile.medianPitchHz - 130) < 6);

  // Multiple data chunks: scanner breaks on first data chunk, so later data is ignored
  const pcmHigh = synthVoicedPcm16(230, 400, 16000);
  const multiDataWav = vmRiff(
    vmChunk('fmt ', vmFmtBody(16000)),
    vmChunk('data', pcm),
    vmChunk('data', pcmHigh)
  );
  const multiDataProfile = extractVoiceAcousticProfileFromWav(multiDataWav);
  assert.ok(multiDataProfile);
  assert.ok(Math.abs(multiDataProfile.medianPitchHz - 140) < 6);

  // First data chunk with 1 byte still breaks scan and returns null despite second valid data
  const tinyFirstDataWav = vmRiff(
    vmChunk('fmt ', vmFmtBody(16000)),
    vmChunk('data', Buffer.from([1])),
    vmChunk('data', pcm)
  );
  assert.equal(extractVoiceAcousticProfileFromWav(tinyFirstDataWav), null);

  // Trailing partial data chunk header (<8 bytes) never yields a data chunk
  const partialHeaderWav = vmRiff(
    vmChunk('fmt ', vmFmtBody(16000)),
    Buffer.from('data', 'ascii')
  );
  assert.equal(extractVoiceAcousticProfileFromWav(partialHeaderWav), null);
});

test('matchSonioxPresetVoice pitch band boundaries 114/138/192/225 and energy thresholds 2.5/1.2/1800/1000/0.35', () => {
  const baseAcoustics = {
    pitchSpreadSemitones: 0.4,
    voicedRms: 0.1,
    voicedRatio: 0.7,
    spectralBrightness: 500,
    voicedDurationMs: 2000,
  };

  // Male pitch band: <114 low, <=138 mid, >138 high
  const maleCases: Array<{ hz: number; band: 'low' | 'mid' | 'high'; voiceId: string }> = [
    { hz: 113.999, band: 'low', voiceId: 'Nathan' },
    { hz: 114, band: 'mid', voiceId: 'Logan' },
    { hz: 138, band: 'mid', voiceId: 'Logan' },
    { hz: 138.001, band: 'high', voiceId: 'Shane' },
  ];
  for (const c of maleCases) {
    const matched = matchSonioxPresetVoice({
      gender: 'male',
      sourceLang: 'en',
      acoustics: profile({ ...baseAcoustics, medianPitchHz: c.hz }),
    });
    assert.equal(matched.pitchBand, c.band, `male band at ${c.hz}`);
    assert.equal(matched.voiceId, c.voiceId, `male voice at ${c.hz}`);
  }

  // Female pitch band: <192 low, <=225 mid, >225 high
  const femaleCases: Array<{ hz: number; band: 'low' | 'mid' | 'high'; voiceId: string }> = [
    { hz: 191.999, band: 'low', voiceId: 'Juliet' },
    { hz: 192, band: 'mid', voiceId: 'Grace' },
    { hz: 225, band: 'mid', voiceId: 'Grace' },
  ];
  for (const c of femaleCases) {
    const matched = matchSonioxPresetVoice({
      gender: 'female',
      sourceLang: 'en',
      acoustics: profile({ ...baseAcoustics, medianPitchHz: c.hz }),
    });
    assert.equal(matched.pitchBand, c.band, `female band at ${c.hz}`);
    assert.equal(matched.voiceId, c.voiceId, `female voice at ${c.hz}`);
  }
  // At high pitch with calm energy the mid/calm candidate ties high/bright and
  // wins on catalog order; with bright energy the high band clearly wins.
  const highCalmTie = matchSonioxPresetVoice({
    gender: 'female',
    sourceLang: 'en',
    acoustics: profile({ ...baseAcoustics, medianPitchHz: 225.001 }),
  });
  assert.equal(highCalmTie.pitchBand, 'mid');
  assert.equal(highCalmTie.voiceId, 'Grace');
  for (const c of [
    { hz: 225, band: 'mid' as const, voiceId: 'Brooke' },
    { hz: 225.001, band: 'high' as const, voiceId: 'Nora' },
  ]) {
    const matched = matchSonioxPresetVoice({
      gender: 'female',
      sourceLang: 'en',
      acoustics: profile({
        ...baseAcoustics,
        medianPitchHz: c.hz,
        pitchSpreadSemitones: 2.5,
        spectralBrightness: 1800,
      }),
    });
    assert.equal(matched.pitchBand, c.band, `bright female band at ${c.hz}`);
    assert.equal(matched.voiceId, c.voiceId, `bright female voice at ${c.hz}`);
  }

  const midEnergyVoice = (
    overrides: Partial<VoiceAcousticProfile>
  ): MatchedSonioxPresetVoice =>
    matchSonioxPresetVoice({
      gender: 'female',
      sourceLang: 'en',
      acoustics: profile({
        medianPitchHz: 200,
        pitchSpreadSemitones: 0.4,
        spectralBrightness: 500,
        voicedRatio: 0.7,
        ...overrides,
      }),
    });

  // spread threshold 2.5
  assert.equal(
    midEnergyVoice({ pitchSpreadSemitones: 2.5, spectralBrightness: 500 }).energy,
    'bright'
  );
  assert.equal(
    midEnergyVoice({ pitchSpreadSemitones: 2.499, spectralBrightness: 500 }).energy,
    'balanced'
  );
  // spread threshold 1.2
  assert.equal(
    midEnergyVoice({ pitchSpreadSemitones: 1.2, spectralBrightness: 500 }).energy,
    'balanced'
  );
  assert.equal(
    midEnergyVoice({ pitchSpreadSemitones: 1.199, spectralBrightness: 500 }).energy,
    'calm'
  );
  // brightness threshold 1800
  assert.equal(
    midEnergyVoice({ pitchSpreadSemitones: 0.4, spectralBrightness: 1800 }).energy,
    'bright'
  );
  assert.equal(
    midEnergyVoice({ pitchSpreadSemitones: 0.4, spectralBrightness: 1799 }).energy,
    'balanced'
  );
  // brightness threshold 1000
  assert.equal(
    midEnergyVoice({ pitchSpreadSemitones: 0.4, spectralBrightness: 1000 }).energy,
    'balanced'
  );
  assert.equal(
    midEnergyVoice({ pitchSpreadSemitones: 0.4, spectralBrightness: 999 }).energy,
    'calm'
  );
  // voicedRatio threshold 0.35 (strict < reduces score by 1)
  assert.equal(
    midEnergyVoice({
      pitchSpreadSemitones: 1.2,
      spectralBrightness: 1000,
      voicedRatio: 0.35,
    }).energy,
    'bright'
  );
  const lowRatio = midEnergyVoice({
    pitchSpreadSemitones: 1.2,
    spectralBrightness: 1000,
    voicedRatio: 0.3499,
  });
  assert.equal(lowRatio.energy, 'balanced');
  assert.equal(lowRatio.voiceId, 'Hazel');

  // Invalid acoustics fall back to no-acoustics starter
  assert.equal(
    matchSonioxPresetVoice({
      gender: 'male',
      sourceLang: 'th',
      acoustics: profile({ medianPitchHz: 0 }),
    }).voiceId,
    'Bayu'
  );
  assert.equal(
    matchSonioxPresetVoice({
      gender: 'male',
      sourceLang: 'th',
      acoustics: profile({ medianPitchHz: Number.NaN }),
    }).voiceId,
    'Bayu'
  );
});

test('FaceToFacePresetVoiceMatcher resets on sample-rate switch, rejects <400ms voiced speech without locking, and trims odd-capacity noise halfway', () => {
  // Sample-rate switch clears accumulated audio, so 700ms@16k + 700ms@8k is still below 1000ms;
  // only the next 700ms@8k triggers a match.
  const matcher = new FaceToFacePresetVoiceMatcher({ matchMinSpeechMs: 1000 });
  const first = matcher.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(120, 700, 16000),
    16000,
    { gender: 'male', sourceLang: 'en' }
  );
  assert.equal(first.newlyMatched, false);
  const switched = matcher.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(120, 700, 8000),
    8000,
    { gender: 'male', sourceLang: 'en' }
  );
  assert.equal(switched.newlyMatched, false);
  assert.equal(matcher.getMatchedVoice('f2f-partner'), undefined);
  const matched = matcher.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(120, 700, 8000),
    8000,
    { gender: 'male', sourceLang: 'en' }
  );
  assert.equal(matched.newlyMatched, true);
  assert.ok(matched.voiceId);
  assert.ok(matched.profile && matched.profile.voicedDurationMs >= 400);

  // Short voiced blip (<400ms voiced duration) never locks; retry with more speech matches
  const shortVoiced = new FaceToFacePresetVoiceMatcher({ matchMinSpeechMs: 250 });
  const tooShort = shortVoiced.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(120, 300, 16000),
    16000,
    { gender: 'male', sourceLang: 'en' }
  );
  assert.equal(tooShort.newlyMatched, false);
  assert.ok(tooShort.profile);
  assert.ok(tooShort.profile.voicedDurationMs > 0);
  assert.ok(tooShort.profile.voicedDurationMs < 400);
  assert.equal(shortVoiced.getMatchedVoice('f2f-partner'), undefined);
  const retried = shortVoiced.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(120, 300, 16000),
    16000,
    { gender: 'male', sourceLang: 'en' }
  );
  assert.equal(retried.newlyMatched, true);
  assert.ok(retried.voiceId);
  assert.equal(shortVoiced.getMatchedVoice('f2f-partner'), retried.voiceId);

  // Exact-capacity noise at an odd sample rate (32002-byte buffer, odd half = 16001)
  // trims floor(half)&~1 = 16000 bytes, keeping 16002 bytes so later voiced speech can lock.
  const oddMatcher = new FaceToFacePresetVoiceMatcher({
    matchMinSpeechMs: 500,
    maxBufferedAudioMs: 1000,
  });
  const sampleRate = 16001;
  const samples = 16001; // exactly 1000ms -> 32002 bytes
  const noise = Buffer.alloc(samples * 2);
  let seed = 0x12345678;
  for (let i = 0; i < samples; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const value = (((seed >>> 8) & 0xffffff) / 0x7fffff - 1) * 0.05;
    noise.writeInt16LE(Math.round(value * 32767), i * 2);
  }
  const noiseResult = oddMatcher.recordSpeech('f2f-partner', noise, sampleRate, {
    gender: 'male',
    sourceLang: 'en',
  });
  assert.equal(noiseResult.newlyMatched, false);
  assert.equal(oddMatcher.getMatchedVoice('f2f-partner'), undefined);
  const voicedResult = oddMatcher.recordSpeech(
    'f2f-partner',
    synthVoicedPcm16(120, 500, sampleRate),
    sampleRate,
    { gender: 'male', sourceLang: 'en' }
  );
  assert.equal(voicedResult.newlyMatched, true);
  assert.ok(voicedResult.voiceId);
  assert.ok(voicedResult.profile);
  assert.ok(Math.abs(voicedResult.profile.medianPitchHz - 120) < 8);
});

test('extractVoiceAcousticProfile and FaceToFacePresetVoiceMatcher invert optional levelerGainDb for consistent physical profiles', () => {
  const sampleRate = 16000;
  const physical = synthVoicedPcm16(145, 600, sampleRate, 0.18);
  const levelerGainDb = 10;
  const leveled = scalePcm16(physical, 10 ** (levelerGainDb / 20));

  const physicalProfile = extractVoiceAcousticProfile(physical, sampleRate);
  assert.ok(physicalProfile);
  const invertedProfile = extractVoiceAcousticProfile(leveled, sampleRate, {
    levelerGainDb,
  });
  assert.ok(invertedProfile);
  const invertedNumberArg = extractVoiceAcousticProfile(
    leveled,
    sampleRate,
    levelerGainDb
  );
  assert.deepEqual(invertedNumberArg, invertedProfile);

  assert.ok(
    Math.abs(invertedProfile.medianPitchHz - physicalProfile.medianPitchHz) < 1
  );
  assert.ok(
    Math.abs(invertedProfile.pitchSpreadSemitones - physicalProfile.pitchSpreadSemitones) <
      0.05
  );
  assert.ok(
    Math.abs(invertedProfile.voicedRms - physicalProfile.voicedRms) /
      physicalProfile.voicedRms <
      0.02,
    `Expected inverted RMS ~${physicalProfile.voicedRms}, got ${invertedProfile.voicedRms}`
  );
  assert.ok(
    Math.abs(invertedProfile.voicedRatio - physicalProfile.voicedRatio) < 0.01
  );
  assert.ok(
    Math.abs(
      invertedProfile.spectralBrightness - physicalProfile.spectralBrightness
    ) / physicalProfile.spectralBrightness <
      0.02
  );

  // Boosting +10 dB without inversion materially skews voicedRms.
  const boostedProfile = extractVoiceAcousticProfile(leveled, sampleRate);
  assert.ok(boostedProfile);
  assert.ok(
    boostedProfile.voicedRms / physicalProfile.voicedRms > 2.5,
    'Leveled profile should be skewed without levelerGainDb inversion'
  );
  // 0 dB / omitted leveler options preserve exact legacy results.
  assert.deepEqual(
    extractVoiceAcousticProfile(physical, sampleRate, { levelerGainDb: 0 }),
    physicalProfile
  );

  const physicalMatcher = new FaceToFacePresetVoiceMatcher({
    matchMinSpeechMs: 500,
  });
  const leveledMatcher = new FaceToFacePresetVoiceMatcher({
    matchMinSpeechMs: 500,
  });
  const physicalResult = physicalMatcher.recordSpeech(
    'f2f-partner',
    physical,
    sampleRate,
    { gender: 'male', sourceLang: 'en' }
  );
  const leveledResult = leveledMatcher.ingestCleanAudio(
    'f2f-partner',
    leveled,
    sampleRate,
    { gender: 'male', sourceLang: 'en' },
    levelerGainDb
  );
  assert.equal(physicalResult.newlyMatched, true);
  assert.equal(leveledResult.newlyMatched, true);
  assert.ok(physicalResult.profile && leveledResult.profile);
  assert.ok(
    Math.abs(leveledResult.profile.voicedRms - physicalResult.profile.voicedRms) /
      physicalResult.profile.voicedRms <
      0.02
  );
  assert.ok(
    Math.abs(
      leveledResult.profile.medianPitchHz - physicalResult.profile.medianPitchHz
    ) < 1
  );
});

test('extractVoiceAcousticProfile and FaceToFacePresetVoiceMatcher recover -46 dBFS far-side speech boosted +12 dB by KPA2 leveling', () => {
  const sampleRate = 16000;
  // -46 dBFS RMS (~0.0050), below the old 0.012 voiced floor and 0.008 speech floor.
  const physical = synthVoicedPcm16(120, 1000, sampleRate, 0.01);
  const physicalProfile = extractVoiceAcousticProfile(physical, sampleRate);
  assert.ok(physicalProfile);
  assert.ok(
    physicalProfile.voicedRms >= 0.0035 && physicalProfile.voicedRms < 0.008,
    `Expected physical voicedRms in soft speech range, got ${physicalProfile.voicedRms}`
  );

  const levelerGainDb = 12;
  const leveled = scalePcm16(physical, 10 ** (levelerGainDb / 20));
  const recovered = extractVoiceAcousticProfile(leveled, sampleRate, {
    levelerGainDb,
  });
  assert.ok(recovered);
  assert.ok(Math.abs(recovered.medianPitchHz - 120) < 4);
  assert.ok(
    Math.abs(recovered.voicedRms - physicalProfile.voicedRms) /
      physicalProfile.voicedRms <
      0.02,
    `Expected recovered RMS ~${physicalProfile.voicedRms}, got ${recovered.voicedRms}`
  );

  const matcher = new FaceToFacePresetVoiceMatcher({ matchMinSpeechMs: 500 });
  const matched = matcher.recordSpeech(
    'f2f-partner',
    leveled,
    sampleRate,
    { gender: 'male', sourceLang: 'en', levelerGainDb }
  );
  assert.equal(matched.newlyMatched, true);
  assert.ok(matched.voiceId);
  assert.ok(matched.profile);
  assert.ok(Math.abs(matched.profile.medianPitchHz - 120) < 4);
  assert.ok(
    Math.abs(matched.profile.voicedRms - physicalProfile.voicedRms) /
      physicalProfile.voicedRms <
      0.02
  );
});
