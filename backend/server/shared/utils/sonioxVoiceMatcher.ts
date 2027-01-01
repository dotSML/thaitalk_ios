import type {
  LanguageCode,
  SpeakerGender,
} from '../types/translator.ts';

export type SonioxVoiceAccent =
  | 'southeast_asian'
  | 'european'
  | 'american';
export type SonioxVoicePitchBand = 'low' | 'mid' | 'high';
export type SonioxVoiceEnergy = 'calm' | 'balanced' | 'bright';
export type SonioxVoiceAge = 'young' | 'middle_aged' | 'old';

export interface SonioxPresetVoiceSpec {
  id: string;
  gender: 'male' | 'female';
  accent: SonioxVoiceAccent;
  pitchBand: SonioxVoicePitchBand;
  energy: SonioxVoiceEnergy;
  age: SonioxVoiceAge;
  /** Optional warm, conversational catalog description (zero secrets). */
  description?: string;
}

export interface VoiceAcousticProfile {
  medianPitchHz: number;
  pitchSpreadSemitones: number;
  voicedRms: number;
  voicedRatio: number;
  spectralBrightness: number;
  voicedDurationMs: number;
}

export interface VoiceAcousticProfileOptions {
  /**
   * Client KPA2 leveler gain applied to the PCM before inversion. When
   * provided and non-zero, the inverse gain is applied before analysis so
   * physical energy/profile matching is not skewed by upward leveling.
   */
  levelerGainDb?: number;
}

export interface MatchedSonioxPresetVoice {
  voiceId: string;
  accent: SonioxVoiceAccent;
  pitchBand: SonioxVoicePitchBand;
  energy: SonioxVoiceEnergy;
  inferredGender: 'male' | 'female';
}

export interface FaceToFacePresetMatcherOptions {
  matchMinSpeechMs?: number;
  maxBufferedAudioMs?: number;
}

export interface FaceToFacePresetRecordParams {
  gender: SpeakerGender;
  sourceLang?: LanguageCode;
  /** Optional KPA2 leveler gain to invert before buffering/analysis. */
  levelerGainDb?: number;
}

export interface FaceToFacePresetMatchResult {
  newlyMatched: boolean;
  voiceId?: string;
  profile?: VoiceAcousticProfile | null;
}

export type FaceToFacePresetSlot = 'f2f-partner' | 'f2f-th';

/**
 * Verified LIVE Soniox `tts-rt-v2` studio preset voice catalog.
 * Source: `GET /v1/shared-voices?model=tts-rt-v2`.
 * Every preset speaks Thai, English, and Estonian natively.
 */
export const SONIOX_PRESET_VOICE_CATALOG: readonly SonioxPresetVoiceSpec[] = [
  // Southeast Asian (Thai speaker source) — male
  { id: 'Bayu', gender: 'male', accent: 'southeast_asian', pitchBand: 'low', energy: 'calm', age: 'middle_aged', description: 'A smooth, softly weighted Indonesian male voice that speaks slowly and puts listeners at ease.' },
  { id: 'Wahyu', gender: 'male', accent: 'southeast_asian', pitchBand: 'mid', energy: 'calm', age: 'middle_aged', description: 'A soft Indonesian male voice with a patient, even manner that explains things without hurrying.' },
  { id: 'Gilang', gender: 'male', accent: 'southeast_asian', pitchBand: 'mid', energy: 'balanced', age: 'middle_aged', description: 'A soft, self-assured Indonesian male voice with a playful, warm conversational touch.' },
  { id: 'Rizky', gender: 'male', accent: 'southeast_asian', pitchBand: 'high', energy: 'bright', age: 'young', description: 'A crisp young Indonesian male voice with a laid-back, friendly brightness for everyday chat.' },
  { id: 'Aiman', gender: 'male', accent: 'southeast_asian', pitchBand: 'high', energy: 'bright', age: 'young', description: 'An animated young Malay male voice with quick, friendly delivery that feels natural in conversation.' },
  // Southeast Asian (Thai speaker source) — female
  { id: 'Mai', gender: 'female', accent: 'southeast_asian', pitchBand: 'mid', energy: 'calm', age: 'young' },
  { id: 'Linh', gender: 'female', accent: 'southeast_asian', pitchBand: 'mid', energy: 'calm', age: 'young' },
  { id: 'Nurul', gender: 'female', accent: 'southeast_asian', pitchBand: 'low', energy: 'calm', age: 'young' },
  { id: 'Huong', gender: 'female', accent: 'southeast_asian', pitchBand: 'mid', energy: 'balanced', age: 'middle_aged' },
  { id: 'Sari', gender: 'female', accent: 'southeast_asian', pitchBand: 'high', energy: 'bright', age: 'middle_aged' },
  { id: 'Reyna', gender: 'female', accent: 'southeast_asian', pitchBand: 'high', energy: 'bright', age: 'middle_aged' },

  // European (Estonian partner source) — male
  { id: 'Bohdan', gender: 'male', accent: 'european', pitchBand: 'low', energy: 'calm', age: 'middle_aged' },
  { id: 'Jonas', gender: 'male', accent: 'european', pitchBand: 'low', energy: 'calm', age: 'middle_aged' },
  { id: 'Tobias', gender: 'male', accent: 'european', pitchBand: 'mid', energy: 'balanced', age: 'middle_aged' },
  { id: 'Marek', gender: 'male', accent: 'european', pitchBand: 'mid', energy: 'balanced', age: 'middle_aged' },
  { id: 'Stefan', gender: 'male', accent: 'european', pitchBand: 'high', energy: 'bright', age: 'middle_aged' },
  { id: 'Florian', gender: 'male', accent: 'european', pitchBand: 'mid', energy: 'balanced', age: 'middle_aged', description: 'A courteous German male voice with a measured, warm conversational manner and no trace of hurry.' },
  // European (Estonian partner source) — female
  { id: 'Marlene', gender: 'female', accent: 'european', pitchBand: 'low', energy: 'calm', age: 'middle_aged' },
  { id: 'Annika', gender: 'female', accent: 'european', pitchBand: 'mid', energy: 'calm', age: 'middle_aged' },
  { id: 'Yana', gender: 'female', accent: 'european', pitchBand: 'mid', energy: 'balanced', age: 'middle_aged' },
  { id: 'Elodie', gender: 'female', accent: 'european', pitchBand: 'low', energy: 'balanced', age: 'young', description: 'A bright young French female voice with forward, friendly diction that stays alert and natural.' },
  { id: 'Lena', gender: 'female', accent: 'european', pitchBand: 'high', energy: 'bright', age: 'young' },
  { id: 'Carmen', gender: 'female', accent: 'european', pitchBand: 'high', energy: 'bright', age: 'middle_aged', description: 'A softly spoken Spanish female voice, warm, articulate, and lightly playful in conversation.' },

  // American (English partner source / fallback) — male
  { id: 'Nathan', gender: 'male', accent: 'american', pitchBand: 'low', energy: 'calm', age: 'middle_aged' },
  { id: 'Reid', gender: 'male', accent: 'american', pitchBand: 'low', energy: 'balanced', age: 'middle_aged' },
  { id: 'Adrian', gender: 'male', accent: 'american', pitchBand: 'low', energy: 'balanced', age: 'middle_aged' },
  { id: 'Logan', gender: 'male', accent: 'american', pitchBand: 'mid', energy: 'balanced', age: 'middle_aged' },
  { id: 'Shane', gender: 'male', accent: 'american', pitchBand: 'high', energy: 'calm', age: 'young' },
  { id: 'Trevor', gender: 'male', accent: 'american', pitchBand: 'mid', energy: 'bright', age: 'middle_aged' },
  { id: 'Bryce', gender: 'male', accent: 'american', pitchBand: 'high', energy: 'bright', age: 'young' },
  // American (English partner source / fallback) — female
  { id: 'Juliet', gender: 'female', accent: 'american', pitchBand: 'low', energy: 'calm', age: 'young' },
  { id: 'Colleen', gender: 'female', accent: 'american', pitchBand: 'low', energy: 'balanced', age: 'middle_aged' },
  { id: 'Grace', gender: 'female', accent: 'american', pitchBand: 'mid', energy: 'calm', age: 'middle_aged' },
  { id: 'Hazel', gender: 'female', accent: 'american', pitchBand: 'mid', energy: 'balanced', age: 'young' },
  { id: 'Iris', gender: 'female', accent: 'american', pitchBand: 'mid', energy: 'calm', age: 'young' },
  { id: 'Brooke', gender: 'female', accent: 'american', pitchBand: 'mid', energy: 'bright', age: 'middle_aged' },
  { id: 'Nora', gender: 'female', accent: 'american', pitchBand: 'high', energy: 'bright', age: 'young' },
  { id: 'Piper', gender: 'female', accent: 'american', pitchBand: 'high', energy: 'bright', age: 'young' },
];

export const DEFAULT_AMERICAN_SONIOX_MALE_VOICES = [
  'Adrian',
  'Logan',
  'Reid',
  'Bryce',
  'Shane',
  'Nathan',
] as const;
export const DEFAULT_AMERICAN_SONIOX_FEMALE_VOICES = [
  'Grace',
  'Brooke',
  'Hazel',
  'Iris',
  'Nora',
  'Juliet',
] as const;
export const DEFAULT_AMERICAN_SONIOX_NEUTRAL_VOICES = [
  'Grace',
  'Adrian',
  'Brooke',
  'Logan',
  'Hazel',
  'Reid',
] as const;

const FRAME_SECONDS = 0.03;
const HOP_SECONDS = 0.015;
const MAX_FRAMES = 240;
const MIN_F0_HZ = 75;
const MAX_F0_HZ = 340;
const VOICED_RMS_MIN = 0.0035;
const YIN_ABSOLUTE_THRESHOLD = 0.15;
const YIN_FALLBACK_THRESHOLD = 0.25;
const SPEECH_BEARING_RMS_MIN = 0.0035;
const F2F_DEFAULT_MATCH_MIN_SPEECH_MS = 1800;
const F2F_DEFAULT_MAX_BUFFERED_AUDIO_MS = 6000;
const PCM_SUBFORMAT_GUID = Buffer.from(
  '0100000000001000800000aa00389b71',
  'hex'
);
const MALE_LOW_PITCH_MAX_HZ = 114;
const MALE_MID_PITCH_MAX_HZ = 138;
const FEMALE_LOW_PITCH_MAX_HZ = 192;
const FEMALE_MID_PITCH_MAX_HZ = 225;
const WIDE_SPREAD_SEMITONES = 2.5;
const NARROW_SPREAD_SEMITONES = 1.2;
const BRIGHT_BRIGHTNESS_HZ = 1800;
const MID_BRIGHTNESS_HZ = 1000;
const LOW_VOICED_RATIO_THRESHOLD = 0.35;
const BRIGHT_ENERGY_SCORE_THRESHOLD = 2;
const HIGH_ENERGY_SCORE = 2;
const MID_ENERGY_SCORE = 1;
const LOW_ENERGY_SCORE = 0;
const LOW_VOICED_RATIO_PENALTY = -1;

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function computePercentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  if (sortedAsc.length === 1) return sortedAsc[0]!;
  const idx = (sortedAsc.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return sortedAsc[lo]! + (sortedAsc[hi]! - sortedAsc[lo]!) * frac;
}

function isSpeechBearingPcm16(pcm: Buffer | Uint8Array, evenBytes: number): boolean {
  const sampleCount = evenBytes / 2;
  if (sampleCount <= 0) return false;
  const view = new DataView(pcm.buffer, pcm.byteOffset, evenBytes);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = view.getInt16(i * 2, true) / 32768;
    sumSq += sample * sample;
  }
  const rms = Math.sqrt(sumSq / sampleCount);
  return rms >= SPEECH_BEARING_RMS_MIN;
}

function invertLevelerGainForProfile(
  pcm16: Buffer | Uint8Array,
  levelerGainDb?: number
): Buffer | Uint8Array {
  if (
    typeof levelerGainDb !== 'number' ||
    !Number.isFinite(levelerGainDb) ||
    Math.abs(levelerGainDb) < 0.01
  ) {
    return pcm16;
  }
  const sampleCount = Math.floor(pcm16.byteLength / 2);
  if (sampleCount <= 0) return pcm16;
  const gain = 10 ** (-levelerGainDb / 20);
  const source = new DataView(pcm16.buffer, pcm16.byteOffset, sampleCount * 2);
  const output = Buffer.allocUnsafe(pcm16.byteLength);
  for (let i = 0; i < sampleCount; i++) {
    const scaled = Math.round(source.getInt16(i * 2, true) * gain);
    const clamped = Math.max(-32768, Math.min(32767, scaled));
    output.writeInt16LE(clamped, i * 2);
  }
  if (pcm16.byteLength % 2 === 1) {
    output[pcm16.byteLength - 1] = pcm16[pcm16.byteLength - 1] ?? 0;
  }
  return output;
}

/**
 * Pure TypeScript acoustic DSP extractor over 16-bit mono PCM.
 * Scans 30 ms voiced frames (`rms >= 0.0035`) across 75–340 Hz using YIN F0
 * estimation and returns median pitch, pitch spread (IQR in semitones),
 * median voiced RMS, voiced ratio, spectral brightness (median voiced
 * zero-crossing rate in Hz), and total voiced duration. Returns `null` when
 * fewer than 3 voiced frames are found. Accepts an optional `levelerGainDb`
 * (either as options object or numeric third argument) to invert client
 * KPA2 leveling before measuring physical energy.
 */
export function extractVoiceAcousticProfile(
  pcm16: Buffer | Uint8Array,
  sampleRate: number,
  optionsOrLevelerGainDb?: VoiceAcousticProfileOptions | number
): VoiceAcousticProfile | null {
  if (!Number.isFinite(sampleRate) || sampleRate < 4000) {
    return null;
  }
  const levelerGainDb =
    typeof optionsOrLevelerGainDb === 'number'
      ? optionsOrLevelerGainDb
      : optionsOrLevelerGainDb?.levelerGainDb;
  const effectivePcm = invertLevelerGainForProfile(pcm16, levelerGainDb);
  const totalSamples = Math.floor(effectivePcm.byteLength / 2);
  const frameSamples = Math.round(sampleRate * FRAME_SECONDS);
  if (frameSamples < 32 || totalSamples < frameSamples) {
    return null;
  }

  const minLag = Math.max(2, Math.floor(sampleRate / MAX_F0_HZ));
  const maxLag = Math.floor(sampleRate / MIN_F0_HZ);
  const windowSize = frameSamples - maxLag - 1;
  if (maxLag <= minLag || windowSize < 16) {
    return null;
  }

  const baseHop = Math.max(1, Math.round(sampleRate * HOP_SECONDS));
  const maxStart = totalSamples - frameSamples;
  const estFrames = Math.floor(maxStart / baseHop) + 1;
  const hop =
    estFrames > MAX_FRAMES
      ? Math.max(baseHop, Math.ceil(maxStart / MAX_FRAMES))
      : baseHop;

  const view = new DataView(
    effectivePcm.buffer,
    effectivePcm.byteOffset,
    totalSamples * 2
  );
  const frame = new Float64Array(frameSamples);
  const cmndf = new Float64Array(maxLag + 1);

  const voicedF0s: number[] = [];
  const voicedRmsValues: number[] = [];
  const voicedZcrHz: number[] = [];
  let totalScannedFrames = 0;
  let voicedFrames = 0;

  for (let start = 0; start <= maxStart; start += hop) {
    totalScannedFrames += 1;
    let mean = 0;
    for (let i = 0; i < frameSamples; i++) {
      const sample = view.getInt16((start + i) * 2, true) / 32768;
      frame[i] = sample;
      mean += sample;
    }
    mean /= frameSamples;

    let energy = 0;
    for (let i = 0; i < frameSamples; i++) {
      const centered = frame[i]! - mean;
      frame[i] = centered;
      energy += centered * centered;
    }
    const rms = Math.sqrt(energy / frameSamples);
    if (rms < VOICED_RMS_MIN) {
      continue;
    }

    cmndf[0] = 1;
    let runningSum = 0;
    for (let tau = 1; tau <= maxLag; tau++) {
      let diff = 0;
      for (let j = 0; j < windowSize; j++) {
        const delta = frame[j]! - frame[j + tau]!;
        diff += delta * delta;
      }
      runningSum += diff;
      cmndf[tau] = runningSum > 0 ? (diff * tau) / runningSum : 1;
    }

    let bestTau = -1;
    for (let tau = minLag; tau <= maxLag; tau++) {
      if (cmndf[tau]! < YIN_ABSOLUTE_THRESHOLD) {
        let localMin = tau;
        while (
          localMin + 1 <= maxLag &&
          cmndf[localMin + 1]! < cmndf[localMin]!
        ) {
          localMin += 1;
        }
        bestTau = localMin;
        break;
      }
    }

    if (bestTau === -1) {
      let globalMinTau = minLag;
      let globalMinVal = cmndf[minLag]!;
      for (let tau = minLag + 1; tau <= maxLag; tau++) {
        const val = cmndf[tau]!;
        if (val < globalMinVal) {
          globalMinVal = val;
          globalMinTau = tau;
        }
      }
      if (globalMinVal < YIN_FALLBACK_THRESHOLD) {
        bestTau = globalMinTau;
      }
    }

    if (bestTau < minLag) {
      continue;
    }

    // Reject monotonic boundary slopes pointing outside the valid 75–340 Hz range
    if (
      bestTau === maxLag &&
      cmndf[maxLag]! < cmndf[maxLag - 1]! &&
      cmndf[maxLag]! >= 0.05
    ) {
      continue;
    }
    if (
      bestTau === minLag &&
      cmndf[minLag]! < cmndf[minLag + 1]! &&
      cmndf[minLag]! >= 0.05
    ) {
      continue;
    }

    let refinedTau = bestTau;
    if (bestTau > minLag && bestTau < maxLag) {
      const s0 = cmndf[bestTau - 1]!;
      const s1 = cmndf[bestTau]!;
      const s2 = cmndf[bestTau + 1]!;
      const denom = 2 * (2 * s1 - s2 - s0);
      if (Math.abs(denom) > 1e-12) {
        const shift = Math.max(-0.5, Math.min(0.5, (s0 - s2) / denom));
        refinedTau = bestTau + shift;
      }
    }

    const f0 = sampleRate / refinedTau;
    if (!Number.isFinite(f0) || f0 < MIN_F0_HZ || f0 > MAX_F0_HZ) {
      continue;
    }

    let crossings = 0;
    let prevPositive = frame[0]! >= 0;
    for (let i = 1; i < frameSamples; i++) {
      const positive = frame[i]! >= 0;
      if (positive !== prevPositive) {
        crossings += 1;
        prevPositive = positive;
      }
    }
    const zcrHz = (crossings * sampleRate) / (2 * frameSamples);

    voicedFrames += 1;
    voicedF0s.push(f0);
    voicedRmsValues.push(rms);
    voicedZcrHz.push(zcrHz);
  }

  if (voicedFrames < 3) {
    return null;
  }

  const sortedF0s = [...voicedF0s].sort((a, b) => a - b);
  const p25 = computePercentile(sortedF0s, 0.25);
  const p75 = computePercentile(sortedF0s, 0.75);
  const pitchSpreadSemitones =
    voicedFrames < 4 || p25 <= 0 || p75 <= 0
      ? 0
      : Math.max(0, 12 * Math.log2(p75 / p25));

  return {
    medianPitchHz: computeMedian(voicedF0s),
    pitchSpreadSemitones,
    voicedRms: computeMedian(voicedRmsValues),
    voicedRatio:
      totalScannedFrames > 0 ? voicedFrames / totalScannedFrames : 0,
    spectralBrightness: computeMedian(voicedZcrHz),
    voicedDurationMs: Math.min(
      (totalSamples / sampleRate) * 1000,
      (voicedFrames * hop / sampleRate) * 1000
    ),
  };
}

/**
 * Parses a standard RIFF/WAVE PCM16 buffer (scanning `fmt ` + `data` chunks
 * safely, downmixing stereo to mono) and delegates to
 * `extractVoiceAcousticProfile`. Returns `null` on non-WAV or corrupt buffers.
 */
export function extractVoiceAcousticProfileFromWav(
  wavBuffer: Buffer
): VoiceAcousticProfile | null {
  try {
    if (!wavBuffer || wavBuffer.byteLength < 44) return null;
    if (
      wavBuffer.toString('ascii', 0, 4) !== 'RIFF' ||
      wavBuffer.toString('ascii', 8, 12) !== 'WAVE'
    ) {
      return null;
    }

    let channels = 0;
    let sampleRate = 0;
    let bitsPerSample = 0;
    let audioFormat = 0;
    let dataOffset = -1;
    let dataSize = 0;
    // KSDATAFORMAT_SUBTYPE_PCM: {00000001-0000-0010-8000-00AA00389B71}

    let offset = 12;
    while (offset + 8 <= wavBuffer.byteLength) {
      const chunkId = wavBuffer.toString('ascii', offset, offset + 4);
      const chunkSize = wavBuffer.readUInt32LE(offset + 4);
      const chunkDataStart = offset + 8;
      const available = wavBuffer.byteLength - chunkDataStart;
      const safeSize = Math.min(chunkSize, available);

      if (chunkId === 'fmt ') {
        if (safeSize < 16) return null;
        audioFormat = wavBuffer.readUInt16LE(chunkDataStart);
        channels = wavBuffer.readUInt16LE(chunkDataStart + 2);
        sampleRate = wavBuffer.readUInt32LE(chunkDataStart + 4);
        bitsPerSample = wavBuffer.readUInt16LE(chunkDataStart + 14);
        if (audioFormat === 0xfffe) {
          // WAVE_FORMAT_EXTENSIBLE: verify the 16-byte subformat GUID is PCM.
          if (safeSize < 40) return null;
          const subformatGuid = wavBuffer.subarray(
            chunkDataStart + 24,
            chunkDataStart + 40
          );
          if (!subformatGuid.equals(PCM_SUBFORMAT_GUID)) return null;
          audioFormat = 1;
        }
      } else if (chunkId === 'data') {
        dataOffset = chunkDataStart;
        dataSize = safeSize;
        break;
      }

      const advance = chunkSize + (chunkSize % 2);
      if (advance <= 0) break;
      offset = chunkDataStart + advance;
    }

    if (
      audioFormat !== 1 ||
      bitsPerSample !== 16 ||
      (channels !== 1 && channels !== 2) ||
      !Number.isFinite(sampleRate) ||
      sampleRate < 4000 ||
      dataOffset < 0 ||
      dataSize < 2
    ) {
      return null;
    }

    const evenDataBytes = dataSize - (dataSize % 2);
    if (channels === 1) {
      const mono = wavBuffer.subarray(dataOffset, dataOffset + evenDataBytes);
      return extractVoiceAcousticProfile(mono, sampleRate);
    }

    const frameBytes = 4;
    const frameCount = Math.floor(evenDataBytes / frameBytes);
    if (frameCount <= 0) return null;
    const mono = Buffer.alloc(frameCount * 2);
    for (let i = 0; i < frameCount; i++) {
      const base = dataOffset + i * frameBytes;
      const left = wavBuffer.readInt16LE(base);
      const right = wavBuffer.readInt16LE(base + 2);
      const mixed = Math.round((left + right) / 2);
      mono.writeInt16LE(mixed, i * 2);
    }
    return extractVoiceAcousticProfile(mono, sampleRate);
  } catch {
    return null;
  }
}

/**
 * Strict default American gender-only preset voice used when BOTH
 * `voiceAutoMatch=false` AND `voiceCloning=false`.
 */
export function resolveDefaultAmericanSonioxVoice(
  gender: SpeakerGender
): string {
  if (gender === 'male') return 'Adrian';
  if (gender === 'female') return 'Grace';
  return 'Grace';
}

/**
 * Starter preset voice when acoustic auto-match is enabled but no speech
 * acoustics have been locked yet. Uses accented starter presets for Thai and
 * Estonian speakers, and American starter presets otherwise.
 */
export function resolveStarterMatchedSonioxVoice(
  gender: SpeakerGender,
  sourceLang?: LanguageCode
): string {
  if (sourceLang === 'th') {
    if (gender === 'male') return 'Bayu';
    if (gender === 'female') return 'Huong';
    return 'Linh';
  }
  if (sourceLang === 'et') {
    if (gender === 'male') return 'Tobias';
    if (gender === 'female') return 'Annika';
    return 'Annika';
  }
  if (gender === 'male') return 'Adrian';
  if (gender === 'female') return 'Hazel';
  return 'Grace';
}

function resolveAccentForSourceLang(sourceLang?: LanguageCode): SonioxVoiceAccent {
  if (sourceLang === 'th') return 'southeast_asian';
  if (sourceLang === 'et') return 'european';
  return 'american';
}

function getCatalogEntryByVoiceId(
  voiceId: string,
  gender: 'male' | 'female',
  accent: SonioxVoiceAccent
): SonioxPresetVoiceSpec | undefined {
  return SONIOX_PRESET_VOICE_CATALOG.find(
    (entry) =>
      entry.id === voiceId &&
      entry.gender === gender &&
      entry.accent === accent
  );
}

function toExcludedSet(
  excludeVoices?: ReadonlySet<string> | readonly string[]
): Set<string> {
  return new Set(excludeVoices);
}

function getCandidates(
  gender: 'male' | 'female',
  accent: SonioxVoiceAccent
): SonioxPresetVoiceSpec[] {
  const pool = SONIOX_PRESET_VOICE_CATALOG.filter(
    (entry) => entry.gender === gender && entry.accent === accent
  );
  if (pool.length > 0) return pool;
  return SONIOX_PRESET_VOICE_CATALOG.filter(
    (entry) => entry.gender === gender
  );
}

function resolvePitchBand(
  gender: 'male' | 'female',
  medianPitchHz: number
): SonioxVoicePitchBand {
  if (gender === 'male') {
    if (medianPitchHz < MALE_LOW_PITCH_MAX_HZ) return 'low';
    if (medianPitchHz <= MALE_MID_PITCH_MAX_HZ) return 'mid';
    return 'high';
  }
  if (medianPitchHz < FEMALE_LOW_PITCH_MAX_HZ) return 'low';
  if (medianPitchHz <= FEMALE_MID_PITCH_MAX_HZ) return 'mid';
  return 'high';
}

function resolveEnergyTarget(profile: VoiceAcousticProfile): SonioxVoiceEnergy {
  const spread = profile.pitchSpreadSemitones;
  const brightness = profile.spectralBrightness;
  const voicedRatio = profile.voicedRatio;
  const spreadScore =
    spread >= WIDE_SPREAD_SEMITONES
      ? HIGH_ENERGY_SCORE
      : spread >= NARROW_SPREAD_SEMITONES
      ? MID_ENERGY_SCORE
      : LOW_ENERGY_SCORE;
  const brightScore =
    brightness >= BRIGHT_BRIGHTNESS_HZ
      ? HIGH_ENERGY_SCORE
      : brightness >= MID_BRIGHTNESS_HZ
      ? MID_ENERGY_SCORE
      : LOW_ENERGY_SCORE;
  const ratioScore =
    voicedRatio < LOW_VOICED_RATIO_THRESHOLD ? LOW_VOICED_RATIO_PENALTY : LOW_ENERGY_SCORE;
  const total = spreadScore + brightScore + ratioScore;
  if (total >= BRIGHT_ENERGY_SCORE_THRESHOLD) return 'bright';
  if (spread < NARROW_SPREAD_SEMITONES && brightness < MID_BRIGHTNESS_HZ) {
    return 'calm';
  }
  return 'balanced';
}

const PITCH_RANK: Record<SonioxVoicePitchBand, number> = {
  low: 0,
  mid: 1,
  high: 2,
};
const ENERGY_RANK: Record<SonioxVoiceEnergy, number> = {
  calm: 0,
  balanced: 1,
  bright: 2,
};

function buildNoAcousticsMatch(params: {
  gender: SpeakerGender;
  sourceLang?: LanguageCode;
  excluded: Set<string>;
}): MatchedSonioxPresetVoice {
  const accent = resolveAccentForSourceLang(params.sourceLang);
  const starterVoiceId = resolveStarterMatchedSonioxVoice(
    params.gender,
    params.sourceLang
  );
  const preferredGender: 'male' | 'female' =
    params.gender === 'male'
      ? 'male'
      : params.gender === 'female'
      ? 'female'
      : 'female';
  const starterEntry =
    getCatalogEntryByVoiceId(starterVoiceId, preferredGender, accent) ??
    getCatalogEntryByVoiceId(
      starterVoiceId,
      preferredGender === 'male' ? 'female' : 'male',
      accent
    );
  const inferredGender: 'male' | 'female' =
    params.gender === 'male'
      ? 'male'
      : params.gender === 'female'
      ? 'female'
      : starterEntry?.gender ?? 'female';

  if (!params.excluded.has(starterVoiceId) && starterEntry) {
    return {
      voiceId: starterEntry.id,
      accent: starterEntry.accent,
      pitchBand: starterEntry.pitchBand,
      energy: starterEntry.energy,
      inferredGender,
    };
  }

  const candidates = getCandidates(inferredGender, accent);
  const alternative =
    candidates.find((entry) => !params.excluded.has(entry.id)) ??
    starterEntry ??
    candidates[0]!;
  return {
    voiceId: alternative.id,
    accent: alternative.accent,
    pitchBand: alternative.pitchBand,
    energy: alternative.energy,
    inferredGender,
  };
}

/**
 * Deterministically matches a speaker's acoustic profile to the closest
 * Soniox preset voice within the gender + accent pool.
 */
export function matchSonioxPresetVoice(params: {
  gender: SpeakerGender;
  sourceLang?: LanguageCode;
  acoustics?: VoiceAcousticProfile | null;
  excludeVoices?: ReadonlySet<string> | readonly string[];
}): MatchedSonioxPresetVoice {
  const excluded = toExcludedSet(params.excludeVoices);
  const acoustics = params.acoustics ?? null;
  if (
    !acoustics ||
    !Number.isFinite(acoustics.medianPitchHz) ||
    acoustics.medianPitchHz <= 0
  ) {
    return buildNoAcousticsMatch({
      gender: params.gender,
      sourceLang: params.sourceLang,
      excluded,
    });
  }

  const medianPitchHz = acoustics.medianPitchHz;
  let inferredGender: 'male' | 'female';
  if (params.gender === 'male') {
    inferredGender = 'male';
  } else if (params.gender === 'female') {
    inferredGender = 'female';
  } else if (medianPitchHz < 152) {
    inferredGender = 'male';
  } else {
    // > 175 Hz female, and 152..175 balanced -> female
    inferredGender = 'female';
  }

  const accent = resolveAccentForSourceLang(params.sourceLang);
  const targetPitchBand = resolvePitchBand(inferredGender, medianPitchHz);
  const targetEnergy = resolveEnergyTarget(acoustics);
  const allCandidates = getCandidates(inferredGender, accent);
  // Never auto-select elderly/`old` catalog voices for generic low pitch.
  const nonOldCandidates = allCandidates.filter((c) => c.age !== 'old');
  const candidates =
    nonOldCandidates.length > 0 ? nonOldCandidates : allCandidates;

  let best = candidates[0]!;
  let bestScore = -Infinity;
  for (const candidate of candidates) {
    let score = 0;
    score -=
      Math.abs(PITCH_RANK[candidate.pitchBand] - PITCH_RANK[targetPitchBand]) *
      4;
    score -=
      Math.abs(ENERGY_RANK[candidate.energy] - ENERGY_RANK[targetEnergy]) * 2;
    if (excluded.has(candidate.id)) {
      score -= 100000;
    }
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }

  return {
    voiceId: best.id,
    accent: best.accent,
    pitchBand: best.pitchBand,
    energy: best.energy,
    inferredGender,
  };
}

interface FaceToFacePresetSlotState {
  matchedVoiceId?: string;
  pcmChunks: Buffer[];
  bufferedBytes: number;
  accumulatedMs: number;
  sampleRate: number;
}

/**
 * Session-scoped Face-to-Face preset voice matcher. Accumulates up to 6,000 ms
 * of speech-bearing PCM per speaker slot; once at least `matchMinSpeechMs`
 * (default 1,800 ms) has been recorded, extracts acoustics, matches a distinct
 * Soniox preset voice (excluding the other slot's locked voice), locks it for
 * the rest of the session, and clears buffered PCM.
 */
export class FaceToFacePresetVoiceMatcher {
  private readonly matchMinSpeechMs: number;
  private readonly maxBufferedAudioMs: number;
  private readonly slots: Record<FaceToFacePresetSlot, FaceToFacePresetSlotState> =
    {
      'f2f-partner': {
        pcmChunks: [],
        bufferedBytes: 0,
        accumulatedMs: 0,
        sampleRate: 16000,
      },
      'f2f-th': {
        pcmChunks: [],
        bufferedBytes: 0,
        accumulatedMs: 0,
        sampleRate: 16000,
      },
    };

  constructor(options: FaceToFacePresetMatcherOptions = {}) {
    this.matchMinSpeechMs =
      typeof options.matchMinSpeechMs === 'number' &&
      Number.isFinite(options.matchMinSpeechMs) &&
      options.matchMinSpeechMs > 0
        ? Math.max(100, Math.round(options.matchMinSpeechMs))
        : F2F_DEFAULT_MATCH_MIN_SPEECH_MS;
    this.maxBufferedAudioMs =
      typeof options.maxBufferedAudioMs === 'number' &&
      Number.isFinite(options.maxBufferedAudioMs) &&
      options.maxBufferedAudioMs > 0
        ? Math.max(this.matchMinSpeechMs, Math.round(options.maxBufferedAudioMs))
        : F2F_DEFAULT_MAX_BUFFERED_AUDIO_MS;
  }

  private resetSlotBufferForRate(
    state: FaceToFacePresetSlotState,
    rate: number
  ): void {
    state.pcmChunks = [];
    state.bufferedBytes = 0;
    state.accumulatedMs = 0;
    state.sampleRate = rate;
  }

  private appendSpeechPcm(
    state: FaceToFacePresetSlotState,
    pcm: Buffer | Uint8Array,
    evenBytes: number,
    rate: number,
    maxTotalBytes: number
  ): void {
    const remainingBytes = Math.max(0, maxTotalBytes - state.bufferedBytes);
    const takeBytes = Math.min(evenBytes, remainingBytes - (remainingBytes % 2));
    if (takeBytes > 0) {
      state.pcmChunks.push(Buffer.from(pcm.subarray(0, takeBytes)));
      state.bufferedBytes += takeBytes;
      state.accumulatedMs = (state.bufferedBytes / 2 / rate) * 1000;
    }
  }

  private trimNoisyPresetBuffer(
    state: FaceToFacePresetSlotState,
    maxTotalBytes: number
  ): void {
    if (state.bufferedBytes >= maxTotalBytes) {
      const dropBytes = Math.max(
        2,
        Math.floor(maxTotalBytes / 2) & ~1
      );
      const keptBytes = Math.max(0, state.bufferedBytes - dropBytes);
      const alignedKept = keptBytes - (keptBytes % 2);
      const all = Buffer.concat(state.pcmChunks, state.bufferedBytes);
      state.pcmChunks =
        alignedKept > 0
          ? [Buffer.from(all.subarray(all.byteLength - alignedKept))]
          : [];
      state.bufferedBytes = alignedKept;
      state.accumulatedMs =
        (state.bufferedBytes / 2 / state.sampleRate) * 1000;
    }
  }

  recordSpeech(
    slot: FaceToFacePresetSlot,
    pcm: Buffer | Uint8Array,
    sampleRate: number,
    params: FaceToFacePresetRecordParams
  ): FaceToFacePresetMatchResult {
    const state = this.slots[slot];
    if (state.matchedVoiceId) {
      return { newlyMatched: false };
    }

    const validSampleRate =
      Number.isFinite(sampleRate) && sampleRate >= 4000 ? sampleRate : 16000;
    const effectivePcm = invertLevelerGainForProfile(
      pcm,
      params.levelerGainDb
    );
    const evenBytes =
      effectivePcm.byteLength - (effectivePcm.byteLength % 2);
    if (evenBytes <= 0) {
      return { newlyMatched: false };
    }
    if (!isSpeechBearingPcm16(effectivePcm, evenBytes)) {
      return { newlyMatched: false };
    }

    if (state.sampleRate !== validSampleRate) {
      this.resetSlotBufferForRate(state, validSampleRate);
    }

    const maxTotalBytes =
      Math.floor((this.maxBufferedAudioMs / 1000) * validSampleRate) * 2;
    this.appendSpeechPcm(
      state,
      effectivePcm,
      evenBytes,
      validSampleRate,
      maxTotalBytes
    );

    if (state.accumulatedMs < this.matchMinSpeechMs) {
      return { newlyMatched: false };
    }

    const buffered =
      state.pcmChunks.length > 0
        ? Buffer.concat(state.pcmChunks, state.bufferedBytes)
        : Buffer.alloc(0);
    const profile =
      buffered.byteLength > 0
        ? extractVoiceAcousticProfile(buffered, state.sampleRate)
        : null;

    if (
      !profile ||
      !Number.isFinite(profile.voicedDurationMs) ||
      profile.voicedDurationMs < 400
    ) {
      // Never permanently lock a voice from noisy/unvoiced speech or a short voiced
      // blip. If the recording buffer is at capacity, trim the oldest half so the
      // next speech chunk can replace stale noise and retry the acoustic match.
      this.trimNoisyPresetBuffer(state, maxTotalBytes);
      return { newlyMatched: false, profile };
    }

    const otherSlot: FaceToFacePresetSlot =
      slot === 'f2f-partner' ? 'f2f-th' : 'f2f-partner';
    const excludeVoices: string[] = [];
    const otherVoiceId = this.slots[otherSlot].matchedVoiceId;
    if (otherVoiceId) excludeVoices.push(otherVoiceId);

    const match = matchSonioxPresetVoice({
      gender: params.gender,
      sourceLang: params.sourceLang,
      acoustics: profile,
      excludeVoices,
    });

    state.matchedVoiceId = match.voiceId;
    state.pcmChunks = [];
    state.bufferedBytes = 0;
    state.accumulatedMs = 0;

    return {
      newlyMatched: true,
      voiceId: match.voiceId,
      profile,
    };
  }

  /**
   * Clean-audio ingestion alias for `recordSpeech` supporting optional KPA2
   * `levelerGainDb` inversion in `params` or as an explicit fifth argument.
   */
  ingestCleanAudio(
    slot: FaceToFacePresetSlot,
    pcm: Buffer | Uint8Array,
    sampleRate: number,
    params: FaceToFacePresetRecordParams = { gender: 'neutral' },
    levelerGainDb?: number
  ): FaceToFacePresetMatchResult {
    const effectiveParams =
      typeof levelerGainDb === 'number'
        ? { ...params, levelerGainDb }
        : params;
    return this.recordSpeech(slot, pcm, sampleRate, effectiveParams);
  }

  getMatchedVoice(slot: FaceToFacePresetSlot): string | undefined {
    return this.slots[slot].matchedVoiceId;
  }

  clear(): void {
    for (const slot of ['f2f-partner', 'f2f-th'] as const) {
      this.slots[slot] = {
        pcmChunks: [],
        bufferedBytes: 0,
        accumulatedMs: 0,
        sampleRate: 16000,
      };
    }
  }
}
