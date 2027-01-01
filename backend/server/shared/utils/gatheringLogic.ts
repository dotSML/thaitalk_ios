import type { LiveBinaryAudioFrameTelemetry } from '../../httpSecurity.ts';
import type {
  GatheringSpeakerProfile,
  GatheringSpeakerVoiceStatus,
  PartnerLanguage,
  SpeakerGender,
} from '../types/translator.ts';
import {
  DEFAULT_AMERICAN_SONIOX_FEMALE_VOICES,
  DEFAULT_AMERICAN_SONIOX_MALE_VOICES,
  DEFAULT_AMERICAN_SONIOX_NEUTRAL_VOICES,
  extractVoiceAcousticProfile,
  matchSonioxPresetVoice,
} from './sonioxVoiceMatcher.ts';

export const GATHERING_GEMINI_MALE_VOICES = [
  'Puck',
  'Charon',
  'Fenrir',
  'Orus',
  'Enceladus',
  'Iapetus',
] as const;

export const GATHERING_GEMINI_FEMALE_VOICES = [
  'Kore',
  'Aoede',
  'Zephyr',
  'Leda',
  'Callirrhoe',
  'Despina',
] as const;

export const GATHERING_GEMINI_NEUTRAL_VOICES = [
  'Zephyr',
  'Puck',
  'Aoede',
  'Charon',
  'Kore',
  'Orus',
] as const;

export const GATHERING_SONIOX_MALE_VOICES =
  DEFAULT_AMERICAN_SONIOX_MALE_VOICES;
export const GATHERING_SONIOX_FEMALE_VOICES =
  DEFAULT_AMERICAN_SONIOX_FEMALE_VOICES;
export const GATHERING_SONIOX_NEUTRAL_VOICES =
  DEFAULT_AMERICAN_SONIOX_NEUTRAL_VOICES;

export const GATHERING_CLONE_MIN_SPEECH_MS = 4500;
export const GATHERING_PRESET_MATCH_MIN_SPEECH_MS = 1800;
export const GATHERING_CLONE_MAX_AUDIO_MS = 12000;
export const GATHERING_MAX_CLONED_SPEAKERS = 6;
export const GATHERING_SPEAKER_COLOR_COUNT = 6;
export const GATHERING_SPEAKER_FALLBACK_WINDOW_MS = 2500;
export const GATHERING_RING_BUFFER_DEFAULT_MS = 45_000;
export const KPA2_CLEAN_SPEECH_MIN_PROB = 0.35;

const PITCH_MIN_HZ = 75;
const PITCH_MAX_HZ = 340;
const PITCH_VOICED_RMS_MIN = 0.0035;
const PITCH_SEGMENT_NORM_PEAK = 0.25;
// Matches PITCH_VOICED_RMS_MIN so -46 dBFS far-side speech stays speech-bearing
// after KPA2 leveler gain inversion while near-silent noise (< 0.0035 RMS) is skipped.
const FACE_TO_FACE_CLONE_SPEECH_RMS_MIN = 0.0035;
const FACE_TO_FACE_MAX_CLONE_ATTEMPTS = 2;
const GATHERING_MAX_CLONE_ATTEMPTS = 2;
const PITCH_FRAME_SECONDS = 0.03;
const PITCH_HOP_SECONDS = 0.015;
const PITCH_MAX_FRAMES = 240;
const YIN_ABSOLUTE_THRESHOLD = 0.15;
const MIN_SPEAKER_SAMPLE_RATE = 4000;
const PITCH_SAMPLE_WINDOW = 16;
const PITCH_CHANGE_THRESHOLD_HZ = 5;

function stripControlCharsSingleLine(text: string, maxChars: number): string {
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) {
      if (cp === 0x09 || cp === 0x0a || cp === 0x0d) {
        out += ' ';
      }
      continue;
    }
    out += ch;
  }
  return out.replace(/ {2,}/g, ' ').trim().slice(0, maxChars).trim();
}

function computeMedian(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Pure TypeScript YIN-style normalized difference / autocorrelation F0 estimator.
 * Peak-normalizes each extracted segment to `0.25` (-12 dBFS) before scanning
 * overlapping 30 ms voiced frames (`rawRms >= 0.0035`) across 75–340 Hz,
 * requiring YIN cumulative mean normalized difference dip `<= 0.15`. Returns the
 * median voiced fundamental frequency in Hz, or `null` if unvoiced or too short.
 */
export function estimateSpeakerPitchHz(
  pcm16: Buffer | Uint8Array,
  sampleRate: number
): number | null {
  if (!Number.isFinite(sampleRate) || sampleRate < MIN_SPEAKER_SAMPLE_RATE) {
    return null;
  }
  const totalSamples = Math.floor(pcm16.byteLength / 2);
  const frameSamples = Math.round(sampleRate * PITCH_FRAME_SECONDS);
  if (frameSamples < 32 || totalSamples < frameSamples) {
    return null;
  }

  const minLag = Math.max(2, Math.floor(sampleRate / PITCH_MAX_HZ));
  const maxLag = Math.floor(sampleRate / PITCH_MIN_HZ);
  const windowSize = frameSamples - maxLag - 1;
  if (maxLag <= minLag || windowSize < 16) {
    return null;
  }

  const baseHop = Math.max(1, Math.round(sampleRate * PITCH_HOP_SECONDS));
  const maxStart = totalSamples - frameSamples;
  const estFrames = Math.floor(maxStart / baseHop) + 1;
  const hop =
    estFrames > PITCH_MAX_FRAMES
      ? Math.max(baseHop, Math.ceil(maxStart / PITCH_MAX_FRAMES))
      : baseHop;

  const view = new DataView(pcm16.buffer, pcm16.byteOffset, totalSamples * 2);
  let segmentPeak = 0;
  for (let i = 0; i < totalSamples; i++) {
    const sample = view.getInt16(i * 2, true) / 32768;
    const magnitude = sample < 0 ? -sample : sample;
    if (magnitude > segmentPeak) segmentPeak = magnitude;
  }
  if (segmentPeak < PITCH_VOICED_RMS_MIN) {
    return null;
  }
  const normGain = Math.min(
    PITCH_SEGMENT_NORM_PEAK / segmentPeak,
    PITCH_SEGMENT_NORM_PEAK / PITCH_VOICED_RMS_MIN
  );

  const frame = new Float64Array(frameSamples);
  const cmndf = new Float64Array(maxLag + 1);
  const voicedF0s: number[] = [];

  for (let start = 0; start <= maxStart; start += hop) {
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
    const rawRms = Math.sqrt(energy / frameSamples);
    if (rawRms < PITCH_VOICED_RMS_MIN) {
      continue;
    }
    for (let i = 0; i < frameSamples; i++) {
      frame[i] = frame[i]! * normGain;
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
      if (cmndf[tau]! <= YIN_ABSOLUTE_THRESHOLD) {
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
    if (Number.isFinite(f0) && f0 >= PITCH_MIN_HZ && f0 <= PITCH_MAX_HZ) {
      voicedF0s.push(f0);
    }
  }

  if (voicedF0s.length === 0) {
    return null;
  }

  return Math.round(computeMedian(voicedF0s) * 10) / 10;
}

/**
 * Classifies speaker gender from estimated fundamental frequency:
 * `< 162 Hz -> 'male'`, `>= 178 Hz -> 'female'`, otherwise `'neutral'`.
 */
export function inferGenderFromPitchHz(pitchHz: number | null): SpeakerGender {
  if (pitchHz === null || !Number.isFinite(pitchHz) || pitchHz <= 0) {
    return 'neutral';
  }
  if (pitchHz < 162) return 'male';
  if (pitchHz >= 178) return 'female';
  return 'neutral';
}

interface PcmRingChunk {
  startMs: number;
  endMs: number;
  pcm: Buffer;
  playbackActive: boolean;
  telemetry?: LiveBinaryAudioFrameTelemetry;
}

export interface SpeakerPcmRingBufferOptions {
  maxDurationMs?: number;
  sampleRate?: 8000 | 16000;
}

export interface CleanPcmRangeOptions {
  /**
   * Minimum KPA2 Silero speech probability for a telemetry-bearing chunk to
   * be included. Defaults to `KPA2_CLEAN_SPEECH_MIN_PROB` (0.35).
   */
  minSpeechProb?: number;
  /**
   * When true (default), KPA2 chunks are scaled by the inverse of their
   * reported client leveler gain so voice-clone harvesting and physical
   * loudness analysis reflect true acoustic amplitude. Set false to keep the
   * client-boosted signal. Legacy/chunks without telemetry are never scaled.
   */
  invertLevelerGain?: boolean;
}

export interface CleanPcmRangeResult {
  pcm: Buffer;
  durationMs: number;
  /** Number of telemetry-bearing KPA2 chunks included in the extracted range. */
  telemetryFrameCount?: number;
  /** RMS of the returned (gain-inverted for KPA2) PCM in normalized `[0..1]` units. */
  physicalRms?: number;
}

/**
 * Inverts a client KPA2 upward leveler gain on 16-bit PCM so the output
 * reflects the true physical acoustic amplitude. Returns the original buffer
 * unchanged (zero-copy) when the gain is effectively 0 dB or non-finite.
 */
export function invertLevelerGainPcm16(
  pcm: Buffer,
  levelerGainDb: number
): Buffer {
  if (!Number.isFinite(levelerGainDb) || Math.abs(levelerGainDb) < 0.01) {
    return pcm;
  }
  const sampleCount = Math.floor(pcm.byteLength / 2);
  if (sampleCount <= 0) return pcm;
  const gain = 10 ** (-levelerGainDb / 20);
  const source = new DataView(pcm.buffer, pcm.byteOffset, sampleCount * 2);
  const output = Buffer.allocUnsafe(pcm.byteLength);
  for (let i = 0; i < sampleCount; i++) {
    const scaled = Math.round(source.getInt16(i * 2, true) * gain);
    const clamped = Math.max(-32768, Math.min(32767, scaled));
    output.writeInt16LE(clamped, i * 2);
  }
  if (pcm.byteLength % 2 === 1) {
    output[pcm.byteLength - 1] = pcm[pcm.byteLength - 1] ?? 0;
  }
  return output;
}

function computeNormalizedPcm16Rms(pcm: Buffer): number {
  const sampleCount = Math.floor(pcm.byteLength / 2);
  if (sampleCount <= 0) return 0;
  const view = new DataView(pcm.buffer, pcm.byteOffset, sampleCount * 2);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = view.getInt16(i * 2, true) / 32768;
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
}

/**
 * Bounded rolling PCM16 audio ring buffer tracking cumulative stream timestamps
 * (`totalAudioMs`) so Gathering Mode can extract clean speaker audio ranges
 * corresponding to Soniox `[turnStartMs, turnEndMs]` windows while excluding
 * any chunks recorded during active loudspeaker playback. KPA2 telemetry
 * chunks additionally require clean VAD/echo/impulse telemetry and have their
 * client leveler gain inverted so downstream voice cloning, YIN F0, and
 * loudness/speaker analysis see true physical acoustic amplitude.
 */
export class SpeakerPcmRingBuffer {
  private readonly maxDurationMsValue: number;
  private readonly sampleRateValue: 8000 | 16000;
  private readonly chunks: PcmRingChunk[] = [];
  private totalAudioMsValue = 0;

  constructor(options: SpeakerPcmRingBufferOptions = {}) {
    this.maxDurationMsValue =
      typeof options.maxDurationMs === 'number' &&
      Number.isFinite(options.maxDurationMs) &&
      options.maxDurationMs > 0
        ? options.maxDurationMs
        : GATHERING_RING_BUFFER_DEFAULT_MS;
    this.sampleRateValue = options.sampleRate === 8000 ? 8000 : 16000;
  }

  get totalAudioMs(): number {
    return this.totalAudioMsValue;
  }

  get sampleRate(): 8000 | 16000 {
    return this.sampleRateValue;
  }

  get maxDurationMs(): number {
    return this.maxDurationMsValue;
  }

  pushPcm(
    pcm: Buffer | Uint8Array,
    options?: {
      playbackActive?: boolean;
      telemetry?: LiveBinaryAudioFrameTelemetry;
    }
  ): void {
    const evenBytes = pcm.byteLength - (pcm.byteLength % 2);
    if (evenBytes <= 0) return;

    const copied = Buffer.from(pcm.subarray(0, evenBytes));
    const chunkDurationMs = (evenBytes / 2 / this.sampleRateValue) * 1000;
    const startMs = this.totalAudioMsValue;
    const endMs = startMs + chunkDurationMs;
    this.totalAudioMsValue = endMs;

    this.chunks.push({
      startMs,
      endMs,
      pcm: copied,
      playbackActive: Boolean(options?.playbackActive),
      ...(options?.telemetry ? { telemetry: options.telemetry } : {}),
    });

    const cutoffMs = Math.max(0, this.totalAudioMsValue - this.maxDurationMsValue);
    this.pruneRingChunks(cutoffMs);
    this.trimRingHead(cutoffMs);
  }

  private pruneRingChunks(cutoffMs: number): void {
    while (this.chunks.length > 0 && this.chunks[0]!.endMs <= cutoffMs) {
      this.chunks.shift();
    }
  }

  private trimRingHead(cutoffMs: number): void {
    if (this.chunks.length > 0 && this.chunks[0]!.startMs < cutoffMs) {
      const head = this.chunks[0]!;
      const trimMs = cutoffMs - head.startMs;
      const trimSamples = Math.floor((trimMs / 1000) * this.sampleRateValue);
      const trimBytes = Math.min(head.pcm.byteLength, trimSamples * 2);
      if (trimBytes >= head.pcm.byteLength) {
        this.chunks.shift();
      } else if (trimBytes > 0) {
        this.chunks[0] = {
          ...head,
          startMs: head.startMs + (trimSamples / this.sampleRateValue) * 1000,
          pcm: Buffer.from(head.pcm.subarray(trimBytes)),
        };
      }
    }
  }

  extractCleanRange(
    startMs: number,
    endMs: number,
    options: CleanPcmRangeOptions = {}
  ): CleanPcmRangeResult {
    if (
      !Number.isFinite(startMs) ||
      !Number.isFinite(endMs) ||
      endMs <= startMs
    ) {
      return { pcm: Buffer.alloc(0), durationMs: 0 };
    }

    const minSpeechProb =
      typeof options.minSpeechProb === 'number' &&
      Number.isFinite(options.minSpeechProb)
        ? options.minSpeechProb
        : KPA2_CLEAN_SPEECH_MIN_PROB;
    const invertLevelerGain = options.invertLevelerGain !== false;
    const slices: Buffer[] = [];
    let sawTelemetry = false;
    let telemetryFrameCount = 0;
    for (const chunk of this.chunks) {
      if (chunk.playbackActive) continue;
      if (chunk.endMs <= startMs || chunk.startMs >= endMs) continue;

      const telemetry = chunk.telemetry;
      if (telemetry) {
        sawTelemetry = true;
        if (
          telemetry.isPlaybackActive === true ||
          telemetry.isImpulseClamped === true ||
          telemetry.sileroSpeechProb < minSpeechProb
        ) {
          continue;
        }
      }

      const ovStart = Math.max(chunk.startMs, startMs);
      const ovEnd = Math.min(chunk.endMs, endMs);
      const chunkSamples = chunk.pcm.byteLength / 2;
      const startSample = Math.max(
        0,
        Math.floor(((ovStart - chunk.startMs) / 1000) * this.sampleRateValue)
      );
      const endSample = Math.min(
        chunkSamples,
        Math.ceil(((ovEnd - chunk.startMs) / 1000) * this.sampleRateValue)
      );
      if (endSample > startSample) {
        let slice = chunk.pcm.subarray(startSample * 2, endSample * 2);
        if (telemetry) {
          telemetryFrameCount += 1;
          if (invertLevelerGain) {
            slice = invertLevelerGainPcm16(slice, telemetry.levelerGainDb);
          }
        }
        slices.push(slice);
      }
    }

    const pcm = slices.length > 0 ? Buffer.concat(slices) : Buffer.alloc(0);
    const durationMs = (pcm.byteLength / 2 / this.sampleRateValue) * 1000;
    return {
      pcm,
      durationMs,
      ...(sawTelemetry
        ? {
            telemetryFrameCount,
            physicalRms: computeNormalizedPcm16Rms(pcm),
          }
        : {}),
    };
  }

  clear(): void {
    this.chunks.length = 0;
    this.totalAudioMsValue = 0;
  }
}

export type FaceToFaceVoiceSlot = 'f2f-partner' | 'f2f-th';

export interface FaceToFaceVoiceCloneTrackerOptions {
  cloneMinSpeechMs?: number;
  cloneMaxAudioMs?: number;
  maxCloneAttempts?: number;
}

export interface FaceToFaceSpeechRecordResult {
  readyForClone: boolean;
  enrollmentPcm?: Buffer;
  sampleRate: number;
}

export interface FaceToFacePendingCloneSlot {
  slot: FaceToFaceVoiceSlot;
  enrollmentPcm: Buffer;
  sampleRate: number;
}

interface FaceToFaceVoiceSlotState {
  voiceStatus: GatheringSpeakerVoiceStatus;
  clonedVoiceId?: string;
  pcmChunks: Buffer[];
  bufferedBytes: number;
  accumulatedMs: number;
  sampleRate: number;
  attempts: number;
  pendingEnrollmentPcm?: Buffer;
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
  return rms >= FACE_TO_FACE_CLONE_SPEECH_RMS_MIN;
}

const FACE_TO_FACE_VOICE_SLOTS: readonly FaceToFaceVoiceSlot[] = [
  'f2f-partner',
  'f2f-th',
];

/**
 * Session-scoped Face-to-Face Auto Live ephemeral voice clone tracker.
 * Accumulates clean, echo-free PCM per speaker slot in RAM until enough speech
 * has been heard to enroll a zero-setup cloned voice, then tracks clone state
 * transitions independently for each side without blocking live TTS. Slices
 * harvested from `SpeakerPcmRingBuffer.extractCleanRange` have KPA2 client
 * leveler gain inverted, so enrollment keeps true physical speech level.
 */
export class FaceToFaceVoiceCloneTracker {
  private cloneMinSpeechMs: number;
  private readonly cloneMaxAudioMs: number;
  private readonly maxCloneAttempts: number;
  private readonly slots: Record<FaceToFaceVoiceSlot, FaceToFaceVoiceSlotState> =
    {
      'f2f-partner': {
        voiceStatus: 'preset',
        pcmChunks: [],
        bufferedBytes: 0,
        accumulatedMs: 0,
        sampleRate: 16000,
        attempts: 0,
      },
      'f2f-th': {
        voiceStatus: 'preset',
        pcmChunks: [],
        bufferedBytes: 0,
        accumulatedMs: 0,
        sampleRate: 16000,
        attempts: 0,
      },
    };

  constructor(options: FaceToFaceVoiceCloneTrackerOptions = {}) {
    this.cloneMinSpeechMs =
      typeof options.cloneMinSpeechMs === 'number' &&
      Number.isFinite(options.cloneMinSpeechMs) &&
      options.cloneMinSpeechMs > 0
        ? Math.max(1000, Math.round(options.cloneMinSpeechMs))
        : GATHERING_CLONE_MIN_SPEECH_MS;
    this.cloneMaxAudioMs =
      typeof options.cloneMaxAudioMs === 'number' &&
      Number.isFinite(options.cloneMaxAudioMs) &&
      options.cloneMaxAudioMs > 0
        ? Math.max(1, Math.round(options.cloneMaxAudioMs))
        : GATHERING_CLONE_MAX_AUDIO_MS;
    this.maxCloneAttempts =
      typeof options.maxCloneAttempts === 'number' &&
      Number.isFinite(options.maxCloneAttempts) &&
      options.maxCloneAttempts > 0
        ? Math.max(1, Math.floor(options.maxCloneAttempts))
        : FACE_TO_FACE_MAX_CLONE_ATTEMPTS;
  }

  setCloneMinSpeechMs(ms: number): void {
    if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) {
      this.cloneMinSpeechMs = Math.max(1000, Math.round(ms));
    }
  }

  recordSpeech(
    slot: FaceToFaceVoiceSlot,
    pcm: Buffer | Uint8Array,
    sampleRate: number
  ): FaceToFaceSpeechRecordResult {
    const state = this.slots[slot];
    const validSampleRate =
      Number.isFinite(sampleRate) && sampleRate >= MIN_SPEAKER_SAMPLE_RATE
        ? sampleRate
        : 16000;
    if (
      state.voiceStatus === 'cloning' ||
      state.voiceStatus === 'cloned' ||
      state.voiceStatus === 'failed'
    ) {
      return { readyForClone: false, sampleRate: state.sampleRate };
    }

    const evenBytes = pcm.byteLength - (pcm.byteLength % 2);
    if (evenBytes <= 0) {
      return { readyForClone: false, sampleRate: state.sampleRate };
    }

    if (!isSpeechBearingPcm16(pcm, evenBytes)) {
      return { readyForClone: false, sampleRate: state.sampleRate };
    }

    if (state.sampleRate !== validSampleRate) {
      state.pcmChunks = [];
      state.bufferedBytes = 0;
      state.accumulatedMs = 0;
      state.pendingEnrollmentPcm = undefined;
      state.sampleRate = validSampleRate;
    }

    const maxTotalBytes =
      Math.floor((this.cloneMaxAudioMs / 1000) * validSampleRate) * 2;
    const remainingBytes = Math.max(0, maxTotalBytes - state.bufferedBytes);
    const takeBytes = Math.min(evenBytes, remainingBytes - (remainingBytes % 2));
    if (takeBytes > 0) {
      state.pcmChunks.push(Buffer.from(pcm.subarray(0, takeBytes)));
      state.bufferedBytes += takeBytes;
      state.accumulatedMs =
        (state.bufferedBytes / 2 / validSampleRate) * 1000;
    }

    if (
      state.voiceStatus === 'preset' &&
      state.accumulatedMs >= this.cloneMinSpeechMs
    ) {
      const cappedBytes = Math.min(state.bufferedBytes, maxTotalBytes);
      const enrollmentPcm =
        state.pcmChunks.length > 0
          ? Buffer.concat(state.pcmChunks, cappedBytes)
          : Buffer.alloc(0);
      state.pendingEnrollmentPcm = enrollmentPcm;
      return {
        readyForClone: true,
        enrollmentPcm,
        sampleRate: state.sampleRate,
      };
    }

    return { readyForClone: false, sampleRate: state.sampleRate };
  }

  markCloning(slot: FaceToFaceVoiceSlot): boolean {
    const state = this.slots[slot];
    if (state.voiceStatus !== 'preset') return false;
    state.voiceStatus = 'cloning';
    state.pendingEnrollmentPcm = undefined;
    state.pcmChunks = [];
    state.bufferedBytes = 0;
    state.accumulatedMs = 0;
    return true;
  }

  markCloned(slot: FaceToFaceVoiceSlot, voiceId: string): boolean {
    const state = this.slots[slot];
    const cleanVoiceId =
      typeof voiceId === 'string' ? voiceId.trim() : '';
    if (state.voiceStatus !== 'cloning' || !cleanVoiceId) return false;
    state.voiceStatus = 'cloned';
    state.clonedVoiceId = cleanVoiceId;
    state.pendingEnrollmentPcm = undefined;
    state.pcmChunks = [];
    state.bufferedBytes = 0;
    return true;
  }

  markCloneFailed(slot: FaceToFaceVoiceSlot): boolean {
    const state = this.slots[slot];
    if (state.voiceStatus !== 'cloning') return false;
    state.attempts += 1;
    state.clonedVoiceId = undefined;
    state.pendingEnrollmentPcm = undefined;
    state.pcmChunks = [];
    state.bufferedBytes = 0;
    state.accumulatedMs = 0;
    state.voiceStatus =
      state.attempts < this.maxCloneAttempts ? 'preset' : 'failed';
    return true;
  }

  getClonedVoiceId(slot: FaceToFaceVoiceSlot): string | undefined {
    const state = this.slots[slot];
    return state.voiceStatus === 'cloned' ? state.clonedVoiceId : undefined;
  }

  hasActiveOrPendingClones(): boolean {
    return FACE_TO_FACE_VOICE_SLOTS.some((slot) => {
      const status = this.slots[slot].voiceStatus;
      return status === 'cloning' || status === 'cloned';
    });
  }

  getPendingCloneSlots(): FaceToFacePendingCloneSlot[] {
    const pending: FaceToFacePendingCloneSlot[] = [];
    for (const slot of FACE_TO_FACE_VOICE_SLOTS) {
      const state = this.slots[slot];
      if (
        state.voiceStatus === 'preset' &&
        state.pendingEnrollmentPcm &&
        state.pendingEnrollmentPcm.byteLength > 0
      ) {
        pending.push({
          slot,
          enrollmentPcm: state.pendingEnrollmentPcm,
          sampleRate: state.sampleRate,
        });
      }
    }
    return pending;
  }
}

interface InternalSpeakerState {
  speakerId: string;
  ordinal: number;
  defaultLabel: string;
  label: string;
  customName?: string;
  gender: SpeakerGender;
  genderLockedByUser: boolean;
  estimatedPitchHz?: number;
  pitchSamplesHz: number[];
  geminiVoiceName: string;
  sonioxVoiceName: string;
  presetMatched: boolean;
  clonedVoiceId?: string;
  voiceStatus: GatheringSpeakerVoiceStatus;
  colorIndex: number;
  speechDurationMs: number;
  enrollmentSampleRate: number | null;
  enrollmentChunks: Buffer[];
  enrollmentBytes: number;
  enrollmentDurationMs: number;
  attempts: number;
}

export interface GatheringSpeakerRegistryOptions {
  maxClonedSpeakers?: number;
  cloneMinSpeechMs?: number;
  maxCloneAttempts?: number;
  voiceAutoMatch?: boolean;
  partnerLang?: PartnerLanguage;
  now?: () => number;
}

export interface RecordSpeakerSpeechResult {
  profile: GatheringSpeakerProfile;
  changed: boolean;
  readyForClone: boolean;
  enrollmentPcm?: Buffer;
}

function getGeminiPoolForGender(gender: SpeakerGender): readonly string[] {
  if (gender === 'male') return GATHERING_GEMINI_MALE_VOICES;
  if (gender === 'female') return GATHERING_GEMINI_FEMALE_VOICES;
  return GATHERING_GEMINI_NEUTRAL_VOICES;
}

function getSonioxPoolForGender(gender: SpeakerGender): readonly string[] {
  if (gender === 'male') return GATHERING_SONIOX_MALE_VOICES;
  if (gender === 'female') return GATHERING_SONIOX_FEMALE_VOICES;
  return GATHERING_SONIOX_NEUTRAL_VOICES;
}

/**
 * Session-scoped Gathering Mode speaker registry managing diarized room speakers,
 * distinct Gemini & Soniox voice pools, pitch-based gender refinement, user name/gender
 * overrides, bounded clean enrollment PCM accumulation, and ephemeral clone quotas.
 * KPA2 clean slices arrive gain-inverted so YIN pitch, acoustic preset matching,
 * and enrollment amplitude all reflect the true physical acoustic level.
 */
export class GatheringSpeakerRegistry {
  private readonly maxClonedSpeakers: number;
  private cloneMinSpeechMs: number;
  private readonly maxCloneAttempts: number;
  private readonly voiceAutoMatch: boolean;
  private readonly partnerLang: PartnerLanguage;
  private readonly now: () => number;
  private readonly speakers = new Map<string, InternalSpeakerState>();
  private nextOrdinal = 0;
  private lastRoomSpeakerId: string | null = null;
  private lastRoomSpeakerAtMs = 0;

  constructor(options: GatheringSpeakerRegistryOptions = {}) {
    this.maxClonedSpeakers =
      typeof options.maxClonedSpeakers === 'number' &&
      Number.isInteger(options.maxClonedSpeakers) &&
      options.maxClonedSpeakers >= 0
        ? options.maxClonedSpeakers
        : GATHERING_MAX_CLONED_SPEAKERS;
    this.cloneMinSpeechMs =
      typeof options.cloneMinSpeechMs === 'number' &&
      Number.isFinite(options.cloneMinSpeechMs) &&
      options.cloneMinSpeechMs > 0
        ? Math.round(options.cloneMinSpeechMs)
        : GATHERING_CLONE_MIN_SPEECH_MS;
    this.now = options.now ?? (() => Date.now());
    this.maxCloneAttempts =
      typeof options.maxCloneAttempts === 'number' &&
      Number.isFinite(options.maxCloneAttempts) &&
      options.maxCloneAttempts > 0
        ? Math.max(1, Math.floor(options.maxCloneAttempts))
        : GATHERING_MAX_CLONE_ATTEMPTS;
    this.voiceAutoMatch = options.voiceAutoMatch === true;
    this.partnerLang = options.partnerLang === 'et' ? 'et' : 'en';
  }

  setCloneMinSpeechMs(ms: number): void {
    if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) {
      this.cloneMinSpeechMs = Math.max(500, Math.round(ms));
    }
  }

  private normalizeSpeakerId(raw: string): string {
    const clean = stripControlCharsSingleLine(raw, 24);
    return clean || '1';
  }

  private toProfile(entry: InternalSpeakerState): GatheringSpeakerProfile {
    return {
      speakerId: entry.speakerId,
      label: entry.label,
      ...(entry.customName ? { customName: entry.customName } : {}),
      gender: entry.gender,
      ...(entry.estimatedPitchHz !== undefined
        ? { estimatedPitchHz: entry.estimatedPitchHz }
        : {}),
      geminiVoiceName: entry.geminiVoiceName,
      sonioxVoiceName: entry.sonioxVoiceName,
      ...(entry.clonedVoiceId ? { clonedVoiceId: entry.clonedVoiceId } : {}),
      voiceStatus: entry.voiceStatus,
      colorIndex: entry.colorIndex,
      speechDurationMs: Math.round(entry.speechDurationMs),
    };
  }

  private pickDistinctVoice(
    pool: readonly string[],
    currentVoice: string | undefined,
    excludeSpeakerId: string,
    getUsedVoice: (state: InternalSpeakerState) => string,
    ordinal: number
  ): string {
    if (currentVoice && pool.includes(currentVoice)) {
      return currentVoice;
    }
    const counts = new Map<string, number>();
    for (const voice of pool) {
      counts.set(voice, 0);
    }
    for (const [id, state] of this.speakers.entries()) {
      if (id === excludeSpeakerId) continue;
      const used = getUsedVoice(state);
      if (counts.has(used)) {
        counts.set(used, (counts.get(used) ?? 0) + 1);
      }
    }
    for (const voice of pool) {
      if ((counts.get(voice) ?? 0) === 0) {
        return voice;
      }
    }
    // Every voice in pool is already taken: pick least-used, cycling by speaker ordinal
    let bestVoice = pool[(ordinal - 1) % pool.length]!;
    let bestCount = counts.get(bestVoice) ?? Infinity;
    for (const voice of pool) {
      const count = counts.get(voice) ?? 0;
      if (count < bestCount) {
        bestCount = count;
        bestVoice = voice;
      }
    }
    return bestVoice;
  }

  private maybeApplyAcousticPresetMatch(
    entry: InternalSpeakerState,
    force: boolean
  ): boolean {
    if (!this.voiceAutoMatch) return false;
    if (entry.presetMatched && !force) return false;
    if (entry.speechDurationMs < GATHERING_PRESET_MATCH_MIN_SPEECH_MS) {
      return false;
    }
    if (
      entry.enrollmentSampleRate === null ||
      entry.enrollmentChunks.length === 0
    ) {
      return false;
    }
    const buffered = Buffer.concat(entry.enrollmentChunks);
    if (buffered.byteLength <= 0) return false;
    const profile = extractVoiceAcousticProfile(
      buffered,
      entry.enrollmentSampleRate
    );
    const excludeVoices = this.collectOtherSpeakerSonioxVoices(entry.speakerId);
    const match = matchSonioxPresetVoice({
      gender: entry.gender,
      sourceLang: this.partnerLang,
      acoustics: profile,
      excludeVoices,
    });
    entry.presetMatched = true;
    if (entry.sonioxVoiceName !== match.voiceId) {
      entry.sonioxVoiceName = match.voiceId;
      return true;
    }
    return false;
  }

  private collectOtherSpeakerSonioxVoices(excludeSpeakerId: string): string[] {
    const excludeVoices: string[] = [];
    for (const [id, state] of this.speakers.entries()) {
      if (id === excludeSpeakerId) continue;
      if (state.sonioxVoiceName) excludeVoices.push(state.sonioxVoiceName);
    }
    return excludeVoices;
  }

  private countActiveClones(excludeSpeakerId?: string): number {
    let count = 0;
    for (const [id, state] of this.speakers.entries()) {
      if (excludeSpeakerId && id === excludeSpeakerId) continue;
      if (state.voiceStatus === 'cloning' || state.voiceStatus === 'cloned') {
        count += 1;
      }
    }
    return count;
  }

  private getOrCreateInternal(rawSpeakerId: string): {
    entry: InternalSpeakerState;
    created: boolean;
  } {
    const speakerId = this.normalizeSpeakerId(rawSpeakerId);
    const existing = this.speakers.get(speakerId);
    if (existing) {
      return { entry: existing, created: false };
    }

    const ordinal = ++this.nextOrdinal;
    const defaultLabel = `Speaker ${ordinal}`;
    const colorIndex = (ordinal - 1) % GATHERING_SPEAKER_COLOR_COUNT;
    const gender: SpeakerGender = 'neutral';
    const geminiVoiceName = this.pickDistinctVoice(
      getGeminiPoolForGender(gender),
      undefined,
      speakerId,
      (s) => s.geminiVoiceName,
      ordinal
    );
    const sonioxVoiceName = this.pickDistinctVoice(
      getSonioxPoolForGender(gender),
      undefined,
      speakerId,
      (s) => s.sonioxVoiceName,
      ordinal
    );

    const entry: InternalSpeakerState = {
      speakerId,
      ordinal,
      defaultLabel,
      label: defaultLabel,
      gender,
      genderLockedByUser: false,
      pitchSamplesHz: [],
      geminiVoiceName,
      sonioxVoiceName,
      presetMatched: false,
      voiceStatus: 'preset',
      colorIndex,
      speechDurationMs: 0,
      enrollmentSampleRate: null,
      enrollmentChunks: [],
      enrollmentBytes: 0,
      enrollmentDurationMs: 0,
      attempts: 0,
    };
    this.speakers.set(speakerId, entry);
    return { entry, created: true };
  }

  ensureSpeaker(speakerId: string): GatheringSpeakerProfile {
    const { entry } = this.getOrCreateInternal(speakerId);
    return this.toProfile(entry);
  }

  getProfile(speakerId: string): GatheringSpeakerProfile | undefined {
    const normalized = this.normalizeSpeakerId(speakerId);
    const entry = this.speakers.get(normalized);
    return entry ? this.toProfile(entry) : undefined;
  }

  getAllProfiles(): GatheringSpeakerProfile[] {
    return Array.from(this.speakers.values()).map((entry) =>
      this.toProfile(entry)
    );
  }

  private accumulateEnrollmentPcm(
    entry: InternalSpeakerState,
    pcm: Buffer | Uint8Array,
    evenBytes: number,
    validSampleRate: number
  ): void {
    const chunkDurationMs = (evenBytes / 2 / validSampleRate) * 1000;
    entry.speechDurationMs += chunkDurationMs;

    // Accumulate clean enrollment PCM up to GATHERING_CLONE_MAX_AUDIO_MS while eligible
    if (entry.voiceStatus === 'preset') {
      if (
        entry.enrollmentSampleRate !== null &&
        entry.enrollmentSampleRate !== validSampleRate
      ) {
        entry.enrollmentChunks = [];
        entry.enrollmentBytes = 0;
        entry.enrollmentDurationMs = 0;
      }
      entry.enrollmentSampleRate = validSampleRate;
      const maxEnrollmentBytes =
        Math.floor((GATHERING_CLONE_MAX_AUDIO_MS / 1000) * validSampleRate) * 2;
      const remainingBytes = maxEnrollmentBytes - entry.enrollmentBytes;
      if (remainingBytes >= 2) {
        const takeBytes = Math.min(
          evenBytes,
          remainingBytes - (remainingBytes % 2)
        );
        if (takeBytes > 0) {
          entry.enrollmentChunks.push(Buffer.from(pcm.subarray(0, takeBytes)));
          entry.enrollmentBytes += takeBytes;
          entry.enrollmentDurationMs =
            (entry.enrollmentBytes / 2 / validSampleRate) * 1000;
        }
      }
    }
  }

  private refineSpeakerPitchAndGender(
    entry: InternalSpeakerState,
    pcm: Buffer | Uint8Array,
    validSampleRate: number
  ): boolean {
    let changed = false;
    const estimatedPitch = estimateSpeakerPitchHz(pcm, validSampleRate);
    if (estimatedPitch !== null) {
      entry.pitchSamplesHz.push(estimatedPitch);
      if (entry.pitchSamplesHz.length > PITCH_SAMPLE_WINDOW) {
        entry.pitchSamplesHz.shift();
      }
      const prevPitch = entry.estimatedPitchHz;
      const nextPitch = Math.round(computeMedian(entry.pitchSamplesHz) * 10) / 10;
      entry.estimatedPitchHz = nextPitch;
      if (
        prevPitch === undefined ||
        Math.abs(nextPitch - prevPitch) >= PITCH_CHANGE_THRESHOLD_HZ
      ) {
        changed = true;
      }

      if (!entry.genderLockedByUser) {
        const inferred = inferGenderFromPitchHz(nextPitch);
        if (inferred !== entry.gender) {
          entry.gender = inferred;
          const nextGemini = this.pickDistinctVoice(
            getGeminiPoolForGender(inferred),
            entry.geminiVoiceName,
            entry.speakerId,
            (s) => s.geminiVoiceName,
            entry.ordinal
          );
          const nextSoniox =
            this.voiceAutoMatch && entry.presetMatched
              ? entry.sonioxVoiceName
              : this.pickDistinctVoice(
                  getSonioxPoolForGender(inferred),
                  entry.sonioxVoiceName,
                  entry.speakerId,
                  (s) => s.sonioxVoiceName,
                  entry.ordinal
                );
          entry.geminiVoiceName = nextGemini;
          entry.sonioxVoiceName = nextSoniox;
          changed = true;
        }
      }
    }
    return changed;
  }

  recordSpeakerSpeech(
    speakerId: string,
    pcm: Buffer | Uint8Array,
    sampleRate: number,
    nowMs?: number,
    hasExplicitSpeakerTag = true
  ): RecordSpeakerSpeechResult {
    const { entry, created } = this.getOrCreateInternal(speakerId);
    const effectiveNow =
      typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : this.now();
    if (hasExplicitSpeakerTag) {
      this.lastRoomSpeakerId = entry.speakerId;
      this.lastRoomSpeakerAtMs = effectiveNow;
    }

    let changed = created;
    const validSampleRate =
      Number.isFinite(sampleRate) && sampleRate >= MIN_SPEAKER_SAMPLE_RATE
        ? sampleRate
        : 16000;
    const evenBytes = pcm.byteLength - (pcm.byteLength % 2);
    const speechBearing =
      evenBytes > 0 && isSpeechBearingPcm16(pcm, evenBytes);

    if (speechBearing) {
      this.accumulateEnrollmentPcm(entry, pcm, evenBytes, validSampleRate);
      if (this.refineSpeakerPitchAndGender(entry, pcm, validSampleRate)) {
        changed = true;
      }
      if (this.maybeApplyAcousticPresetMatch(entry, false)) {
        changed = true;
      }
    }

    const readyForClone =
      entry.voiceStatus === 'preset' &&
      entry.enrollmentDurationMs >= this.cloneMinSpeechMs &&
      this.countActiveClones() < this.maxClonedSpeakers;

    const enrollmentPcm = readyForClone
      ? Buffer.concat(entry.enrollmentChunks)
      : undefined;

    return {
      profile: this.toProfile(entry),
      changed,
      readyForClone,
      ...(enrollmentPcm ? { enrollmentPcm } : {}),
    };
  }

  /**
   * Returns speakers whose clean enrollment PCM is already long enough to
   * clone, in registration order, capped to the remaining available clone
   * slots. Used to start deferred voice cloning when voice output is turned
   * back on mid-session.
   */
  getCloneReadySpeakers(): Array<{
    speakerId: string;
    enrollmentPcm: Buffer;
    sampleRate: number;
  }> {
    const availableSlots = Math.max(
      0,
      this.maxClonedSpeakers - this.countActiveClones()
    );
    if (availableSlots <= 0) return [];
    const ready: Array<{
      speakerId: string;
      enrollmentPcm: Buffer;
      sampleRate: number;
    }> = [];
    for (const entry of this.speakers.values()) {
      if (ready.length >= availableSlots) break;
      if (entry.voiceStatus !== 'preset') continue;
      if (entry.enrollmentDurationMs < this.cloneMinSpeechMs) continue;
      if (entry.enrollmentChunks.length === 0) continue;
      if (entry.enrollmentSampleRate === null) continue;
      ready.push({
        speakerId: entry.speakerId,
        enrollmentPcm: Buffer.concat(entry.enrollmentChunks),
        sampleRate: entry.enrollmentSampleRate,
      });
    }
    return ready;
  }

  applyUserUpdate(
    speakerId: string,
    update: { customName?: string; gender?: SpeakerGender }
  ): GatheringSpeakerProfile {
    const { entry } = this.getOrCreateInternal(speakerId);

    if (typeof update.customName === 'string') {
      const cleaned = stripControlCharsSingleLine(update.customName, 32);
      if (cleaned) {
        entry.customName = cleaned;
        entry.label = cleaned;
      } else {
        entry.customName = undefined;
        entry.label = entry.defaultLabel;
      }
    }

    if (
      update.gender === 'male' ||
      update.gender === 'female' ||
      update.gender === 'neutral'
    ) {
      entry.genderLockedByUser = true;
      if (update.gender !== entry.gender) {
        entry.gender = update.gender;
        entry.geminiVoiceName = this.pickDistinctVoice(
          getGeminiPoolForGender(update.gender),
          entry.geminiVoiceName,
          entry.speakerId,
          (s) => s.geminiVoiceName,
          entry.ordinal
        );
        entry.sonioxVoiceName = this.pickDistinctVoice(
          getSonioxPoolForGender(update.gender),
          entry.sonioxVoiceName,
          entry.speakerId,
          (s) => s.sonioxVoiceName,
          entry.ordinal
        );
        entry.presetMatched = false;
        this.maybeApplyAcousticPresetMatch(entry, true);
      }
    }

    return this.toProfile(entry);
  }

  markCloning(speakerId: string): boolean {
    const normalized = this.normalizeSpeakerId(speakerId);
    const entry = this.speakers.get(normalized);
    if (!entry) return false;
    if (entry.voiceStatus !== 'preset') {
      return false;
    }
    if (this.countActiveClones() >= this.maxClonedSpeakers) {
      return false;
    }
    entry.voiceStatus = 'cloning';
    return true;
  }

  markCloned(speakerId: string, clonedVoiceId: string): boolean {
    const normalized = this.normalizeSpeakerId(speakerId);
    const entry = this.speakers.get(normalized);
    const cleanVoiceId =
      typeof clonedVoiceId === 'string' ? clonedVoiceId.trim() : '';
    if (!entry || !cleanVoiceId) return false;
    if (this.countActiveClones(entry.speakerId) >= this.maxClonedSpeakers) {
      return false;
    }
    entry.clonedVoiceId = cleanVoiceId;
    entry.voiceStatus = 'cloned';
    entry.enrollmentChunks = [];
    entry.enrollmentBytes = 0;
    entry.enrollmentDurationMs = 0;
    return true;
  }

  markCloneFailed(speakerId: string): boolean {
    const normalized = this.normalizeSpeakerId(speakerId);
    const entry = this.speakers.get(normalized);
    if (!entry) return false;
    entry.attempts += 1;
    entry.clonedVoiceId = undefined;
    entry.voiceStatus =
      entry.attempts < this.maxCloneAttempts ? 'preset' : 'failed';
    entry.enrollmentChunks = [];
    entry.enrollmentBytes = 0;
    entry.enrollmentDurationMs = 0;
    return true;
  }

  resolveEffectiveSpeakerId(rawSpeaker?: string, nowMs?: number): string {
    const effectiveNow =
      typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : this.now();
    const cleaned =
      typeof rawSpeaker === 'string'
        ? stripControlCharsSingleLine(rawSpeaker, 24)
        : '';
    if (cleaned) {
      this.lastRoomSpeakerId = cleaned;
      this.lastRoomSpeakerAtMs = effectiveNow;
      return cleaned;
    }
    if (
      this.lastRoomSpeakerId &&
      effectiveNow >= this.lastRoomSpeakerAtMs &&
      effectiveNow - this.lastRoomSpeakerAtMs <=
        GATHERING_SPEAKER_FALLBACK_WINDOW_MS
    ) {
      return this.lastRoomSpeakerId;
    }
    return '1';
  }

  reset(): void {
    this.speakers.clear();
    this.nextOrdinal = 0;
    this.lastRoomSpeakerId = null;
    this.lastRoomSpeakerAtMs = 0;
  }
}
