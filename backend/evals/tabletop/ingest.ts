import fs from 'fs';
import path from 'path';
import type { PartnerLanguage } from '../../server/shared/types/translator.ts';
import { isLiveModelId } from '../../server/shared/utils/liveModels.ts';
import { parseEvalWav } from '../lib/audio.ts';
import type {
  IngestedSessionMetadata,
  IngestedTabletopSession,
  IngestedTabletopTurn,
  Kpa2FrameTelemetry,
  ManifestSourceMode,
  StageEAudioFrameEvent,
  StageEBargeInDuckEvent,
  StageEEchoShieldEvent,
  StageESessionHeader,
  StageESystemSampleEvent,
  StageETelemetryEvent,
  StageETtsPlayoutEvent,
  StageETurnMarkerEvent,
  TabletopAecBackend,
  TabletopCorpusManifest,
  TabletopLang,
  TabletopManifestTurn,
  TabletopSpeakerSide,
  TabletopSubcorpus,
} from './types.ts';

const SAMPLE_RATE_HZ = 16_000;
const BYTES_PER_MS_16K_MONO_PCM16 = 32; // 16000 samples/s * 2 bytes / 1000 ms

const VALID_SUBCORPORA: ReadonlySet<string> = new Set([
  'fleurs',
  'thai_stress',
  'estonian_quantity',
  'erle_single_talk',
  'barge_in_double_talk',
  'gathering_f0',
]);

const VALID_LANGS: ReadonlySet<string> = new Set(['en', 'th', 'et']);
const VALID_PARTNER_LANGS: ReadonlySet<string> = new Set(['en', 'et']);
const VALID_SIDES: ReadonlySet<string> = new Set(['near', 'far']);
const VALID_SOURCE_MODES: ReadonlySet<string> = new Set([
  'stereo_wav',
  'dual_mono_wavs',
  'mono_wav',
]);
const VALID_AEC_BACKENDS: ReadonlySet<string> = new Set([
  'vpio_videoChat',
  'session_echoCancelledInput',
  'vpio_voiceChat',
  'none',
]);
const VALID_THERMAL_STATES: ReadonlySet<string> = new Set([
  'nominal',
  'fair',
  'serious',
  'critical',
]);
const VALID_GENDERS: ReadonlySet<string> = new Set([
  'male',
  'female',
  'neutral',
]);

const MANIFEST_PATH_FIELDS = [
  'stereoWav',
  'nearWav',
  'farWav',
  'monoWav',
  'ambientWav',
  'ttsReferenceWav',
  'measurementRawWav',
  'postVpioRawWav',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isTabletopSubcorpus(value: unknown): value is TabletopSubcorpus {
  return typeof value === 'string' && VALID_SUBCORPORA.has(value);
}

function isTabletopLang(value: unknown): value is TabletopLang {
  return typeof value === 'string' && VALID_LANGS.has(value);
}

function isPartnerLanguage(value: unknown): value is PartnerLanguage {
  return typeof value === 'string' && VALID_PARTNER_LANGS.has(value);
}

function isTabletopSide(value: unknown): value is TabletopSpeakerSide {
  return typeof value === 'string' && VALID_SIDES.has(value);
}

function isSourceMode(value: unknown): value is ManifestSourceMode {
  return typeof value === 'string' && VALID_SOURCE_MODES.has(value);
}

function isAecBackend(value: unknown): value is TabletopAecBackend {
  return typeof value === 'string' && VALID_AEC_BACKENDS.has(value);
}

function isGender(value: unknown): boolean {
  return typeof value === 'string' && VALID_GENDERS.has(value);
}

function defaultPartnerLang(lang: TabletopLang): PartnerLanguage {
  return lang === 'et' ? 'et' : 'en';
}

function clampFinite(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

// MARK: - WAV utilities

export interface ParsedMultiChannelWav {
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  durationMs: number;
  channelPcm16: Buffer[];
}

/**
 * Validates and de-interleaves a 16 kHz PCM16 WAV with 1 or 2 channels.
 * Extra RIFF chunks (LIST/JUNK/fact/...) are tolerated by the chunk scanner.
 */
export function parseMultiChannelWav(buffer: Buffer): ParsedMultiChannelWav {
  const parsed = parseEvalWav(buffer);
  const info = parsed.info;
  if (info.audioFormat !== 1) {
    throw new Error(
      `Unsupported WAV audio format ${info.audioFormat}; expected PCM (1).`
    );
  }
  if (info.bitsPerSample !== 16) {
    throw new Error(
      `Unsupported WAV bit depth ${info.bitsPerSample}; expected 16-bit PCM.`
    );
  }
  if (info.channels < 1 || info.channels > 2) {
    throw new Error(
      `Unsupported WAV channel count ${info.channels}; expected 1 (mono) or 2 (stereo).`
    );
  }
  if (info.sampleRate !== SAMPLE_RATE_HZ) {
    throw new Error(
      `Unsupported WAV sample rate ${info.sampleRate} Hz; expected ${SAMPLE_RATE_HZ} Hz.`
    );
  }
  if (info.dataLength % 2 !== 0) {
    throw new Error('PCM16 WAV data length must be an even byte count.');
  }
  const frameBytes = info.channels * 2;
  if (info.dataLength % frameBytes !== 0) {
    throw new Error(
      `WAV data length ${info.dataLength} is not aligned to ${info.channels} channel(s) of 16-bit samples.`
    );
  }
  const frameCount = info.dataLength / frameBytes;
  const pcm = parsed.pcm;
  const channelPcm16: Buffer[] = [];
  if (info.channels === 1) {
    channelPcm16.push(Buffer.from(pcm.subarray(0, frameCount * 2)));
  } else {
    const left = Buffer.allocUnsafe(frameCount * 2);
    const right = Buffer.allocUnsafe(frameCount * 2);
    for (let frame = 0; frame < frameCount; frame += 1) {
      const src = frame * 4;
      const dst = frame * 2;
      left[dst] = pcm[src] ?? 0;
      left[dst + 1] = pcm[src + 1] ?? 0;
      right[dst] = pcm[src + 2] ?? 0;
      right[dst + 1] = pcm[src + 3] ?? 0;
    }
    channelPcm16.push(left, right);
  }
  return {
    channels: info.channels,
    sampleRate: info.sampleRate,
    bitsPerSample: info.bitsPerSample,
    durationMs: (frameCount / info.sampleRate) * 1000,
    channelPcm16,
  };
}

function encodePcm16Wav(channelsPcm: readonly Buffer[], sampleRateHz: number): Buffer {
  if (!Number.isFinite(sampleRateHz) || sampleRateHz <= 0) {
    throw new RangeError(`Invalid WAV sampleRateHz: ${String(sampleRateHz)}`);
  }
  const channels = channelsPcm.length;
  if (channels < 1) {
    throw new Error('WAV encoder requires at least one channel.');
  }
  const frameBytes = channels * 2;
  const channelBytes = channelsPcm[0]?.length ?? 0;
  if (channelBytes % 2 !== 0) {
    throw new Error('PCM16 channel buffer must have an even byte length.');
  }
  for (const channel of channelsPcm) {
    if (channel.length !== channelBytes) {
      throw new Error('All WAV channels must have the same byte length.');
    }
  }
  const dataLength = channelBytes * channels;
  const data = Buffer.allocUnsafe(dataLength);
  if (channels === 1) {
    const mono = channelsPcm[0] ?? Buffer.alloc(0);
    mono.copy(data, 0);
  } else {
    const frameCount = channelBytes / 2;
    for (let frame = 0; frame < frameCount; frame += 1) {
      for (let ch = 0; ch < channels; ch += 1) {
        const channel = channelsPcm[ch] ?? Buffer.alloc(0);
        const src = frame * 2;
        const dst = frame * frameBytes + ch * 2;
        data[dst] = channel[src] ?? 0;
        data[dst + 1] = channel[src + 1] ?? 0;
      }
    }
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataLength, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRateHz, 24);
  header.writeUInt32LE(sampleRateHz * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataLength, 40);
  return Buffer.concat([header, data]);
}

export function encodeMonoPcm16Wav(
  pcm16: Buffer,
  sampleRateHz = SAMPLE_RATE_HZ
): Buffer {
  return encodePcm16Wav([pcm16], sampleRateHz);
}

export function encodeStereoPcm16Wav(
  ch0Pcm16: Buffer,
  ch1Pcm16: Buffer,
  sampleRateHz = SAMPLE_RATE_HZ
): Buffer {
  return encodePcm16Wav([ch0Pcm16, ch1Pcm16], sampleRateHz);
}

// MARK: - Gain & PCM mixing

export function dbToLinearGain(db: number): number {
  return Math.pow(10, db / 20);
}

/**
 * Mixes mono 16 kHz PCM16 tracks in Float64 with optional gain (dB) and
 * millisecond start offsets. Negative offsets shift the whole timeline so the
 * earliest track starts at 0 ms; non-negative offsets keep leading silence.
 */
export function mixPcm16Tracks(
  tracks: ReadonlyArray<{ pcm16: Buffer; gainDb?: number; offsetMs?: number }>,
  sampleRateHz = SAMPLE_RATE_HZ
): { pcm16: Buffer; clippedSamples: number } {
  if (!Number.isFinite(sampleRateHz) || sampleRateHz <= 0) {
    throw new RangeError(`Invalid mix sampleRateHz: ${String(sampleRateHz)}`);
  }
  if (tracks.length === 0) {
    return { pcm16: Buffer.alloc(0), clippedSamples: 0 };
  }
  const offsets = tracks.map((track) =>
    isFiniteNumber(track.offsetMs)
      ? Math.round((track.offsetMs / 1000) * sampleRateHz)
      : 0
  );
  const minOffset = Math.min(0, ...offsets);
  const shiftedOffsets = offsets.map((offset) => offset - minOffset);
  let totalSamples = 0;
  const trackSampleCounts = tracks.map((track) => Math.floor(track.pcm16.length / 2));
  for (let i = 0; i < tracks.length; i += 1) {
    const end = (shiftedOffsets[i] ?? 0) + (trackSampleCounts[i] ?? 0);
    if (end > totalSamples) totalSamples = end;
  }
  if (totalSamples <= 0) {
    return { pcm16: Buffer.alloc(0), clippedSamples: 0 };
  }
  const mix = new Float64Array(totalSamples);
  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i];
    if (!track) continue;
    const offset = shiftedOffsets[i] ?? 0;
    const sampleCount = trackSampleCounts[i] ?? 0;
    const gain = dbToLinearGain(isFiniteNumber(track.gainDb) ? track.gainDb : 0);
    for (let s = 0; s < sampleCount; s += 1) {
      const sample = track.pcm16.readInt16LE(s * 2);
      mix[offset + s] = (mix[offset + s] ?? 0) + sample * gain;
    }
  }
  const out = Buffer.allocUnsafe(totalSamples * 2);
  let clippedSamples = 0;
  for (let s = 0; s < totalSamples; s += 1) {
    const rounded = Math.round(mix[s] ?? 0);
    let value = rounded;
    if (rounded > 32767) {
      value = 32767;
      clippedSamples += 1;
    } else if (rounded < -32768) {
      value = -32768;
      clippedSamples += 1;
    }
    out.writeInt16LE(value, s * 2);
  }
  return { pcm16: out, clippedSamples };
}

// MARK: - Corpus manifest validation

function isSafeRelativePathString(rawPath: string): boolean {
  if (!rawPath || rawPath.includes('\0')) return false;
  if (/[\r\n]/.test(rawPath)) return false;
  const normalizedSeparators = rawPath.replace(/\\/g, '/');
  if (
    normalizedSeparators.startsWith('/') ||
    normalizedSeparators.startsWith('//') ||
    /^[A-Za-z]:/.test(normalizedSeparators)
  ) {
    return false;
  }
  const normalized = path.posix.normalize(normalizedSeparators);
  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.endsWith('/')
  ) {
    return false;
  }
  return true;
}

function validatePhoneticMeta(
  rawMeta: unknown,
  label: string,
  errors: string[]
): void {
  if (!isRecord(rawMeta)) {
    errors.push(`${label}.phoneticMeta must be an object.`);
    return;
  }
  if (rawMeta.thaiFiveTone !== undefined) {
    const tone = rawMeta.thaiFiveTone;
    if (!isRecord(tone)) {
      errors.push(`${label}.phoneticMeta.thaiFiveTone must be an object.`);
    } else {
      if (!isNonEmptyString(tone.setId)) {
        errors.push(`${label}.phoneticMeta.thaiFiveTone.setId must be a non-empty string.`);
      }
      if (!isNonEmptyString(tone.targetWord)) {
        errors.push(`${label}.phoneticMeta.thaiFiveTone.targetWord must be a non-empty string.`);
      }
      if (!isStringArray(tone.distractors)) {
        errors.push(`${label}.phoneticMeta.thaiFiveTone.distractors must be a string array.`);
      }
    }
  }
  if (rawMeta.thaiStopVoicing !== undefined) {
    const stop = rawMeta.thaiStopVoicing;
    if (!isRecord(stop)) {
      errors.push(`${label}.phoneticMeta.thaiStopVoicing must be an object.`);
    } else {
      if (!isNonEmptyString(stop.targetWord)) {
        errors.push(`${label}.phoneticMeta.thaiStopVoicing.targetWord must be a non-empty string.`);
      }
      if (
        stop.category !== 'voiced' &&
        stop.category !== 'voiceless_unaspirated' &&
        stop.category !== 'voiceless_aspirated'
      ) {
        errors.push(`${label}.phoneticMeta.thaiStopVoicing.category is invalid.`);
      }
      if (
        stop.devoicedConfusable !== undefined &&
        typeof stop.devoicedConfusable !== 'string'
      ) {
        errors.push(`${label}.phoneticMeta.thaiStopVoicing.devoicedConfusable must be a string.`);
      }
      if (
        stop.aspiratedConfusable !== undefined &&
        typeof stop.aspiratedConfusable !== 'string'
      ) {
        errors.push(`${label}.phoneticMeta.thaiStopVoicing.aspiratedConfusable must be a string.`);
      }
    }
  }
  if (
    rawMeta.expectedThaiFinalParticles !== undefined &&
    !isStringArray(rawMeta.expectedThaiFinalParticles)
  ) {
    errors.push(`${label}.phoneticMeta.expectedThaiFinalParticles must be a string array.`);
  }
  if (rawMeta.estonianQuantity !== undefined) {
    const quantity = rawMeta.estonianQuantity;
    if (!isRecord(quantity)) {
      errors.push(`${label}.phoneticMeta.estonianQuantity must be an object.`);
    } else {
      if (!isNonEmptyString(quantity.pairId)) {
        errors.push(`${label}.phoneticMeta.estonianQuantity.pairId must be a non-empty string.`);
      }
      if (
        quantity.expectedQuantity !== 'Q1' &&
        quantity.expectedQuantity !== 'Q2' &&
        quantity.expectedQuantity !== 'Q3'
      ) {
        errors.push(`${label}.phoneticMeta.estonianQuantity.expectedQuantity is invalid.`);
      }
      if (!isNonEmptyString(quantity.targetForm)) {
        errors.push(`${label}.phoneticMeta.estonianQuantity.targetForm must be a non-empty string.`);
      }
      if (!isStringArray(quantity.distractorForms)) {
        errors.push(`${label}.phoneticMeta.estonianQuantity.distractorForms must be a string array.`);
      }
    }
  }
  if (
    rawMeta.expectedFirstWord !== undefined &&
    typeof rawMeta.expectedFirstWord !== 'string'
  ) {
    errors.push(`${label}.phoneticMeta.expectedFirstWord must be a string.`);
  }
}

function validateManifestTurn(
  rawTurn: unknown,
  index: number,
  seenTurnIds: Set<string>,
  errors: string[]
): void {
  const prefix = `turns[${index}]`;
  if (!isRecord(rawTurn)) {
    errors.push(`${prefix} must be an object.`);
    return;
  }
  const rawTurnId = rawTurn.turnId;
  const label =
    typeof rawTurnId === 'string' && rawTurnId.trim()
      ? `${prefix} (${rawTurnId})`
      : prefix;
  if (!isNonEmptyString(rawTurnId)) {
    errors.push(`${prefix}.turnId must be a non-empty string.`);
  } else if (seenTurnIds.has(rawTurnId)) {
    errors.push(`${prefix}.turnId "${rawTurnId}" must be unique.`);
  } else {
    seenTurnIds.add(rawTurnId);
  }

  if (!isTabletopSubcorpus(rawTurn.subcorpus)) {
    errors.push(`${label}.subcorpus is invalid.`);
  }
  if (!isTabletopLang(rawTurn.lang)) {
    errors.push(`${label}.lang is invalid.`);
  }
  if (
    rawTurn.partnerLang !== undefined &&
    !isPartnerLanguage(rawTurn.partnerLang)
  ) {
    errors.push(`${label}.partnerLang is invalid.`);
  }
  if (!isTabletopSide(rawTurn.side)) {
    errors.push(`${label}.side is invalid.`);
  }
  if (!isFiniteNumber(rawTurn.asymmetryDb)) {
    errors.push(`${label}.asymmetryDb must be a finite number.`);
  }
  if (!isNonEmptyString(rawTurn.referenceText)) {
    errors.push(`${label}.referenceText must be a non-empty string.`);
  }

  const sourceMode = isSourceMode(rawTurn.sourceMode)
    ? rawTurn.sourceMode
    : null;
  if (!sourceMode) {
    errors.push(`${label}.sourceMode is invalid.`);
  }
  const requiredPathFields: readonly string[] = !sourceMode
    ? []
    : sourceMode === 'stereo_wav'
      ? ['stereoWav']
      : sourceMode === 'dual_mono_wavs'
        ? ['nearWav', 'farWav']
        : ['monoWav'];
  for (const field of MANIFEST_PATH_FIELDS) {
    const value = rawTurn[field];
    const required = requiredPathFields.includes(field);
    if (value === undefined) {
      if (required) {
        errors.push(
          `${label}.${field} is required for sourceMode "${sourceMode ?? 'unknown'}".`
        );
      }
      continue;
    }
    if (typeof value !== 'string' || !isSafeRelativePathString(value)) {
      errors.push(
        `${label}.${field} must be a safe relative path within the manifest directory.`
      );
    }
  }

  const finiteOptionalNumbers = [
    'ambientDba',
    'ambientGainDb',
    'overlapOffsetMs',
    'expectedDbfs',
  ] as const;
  for (const field of finiteOptionalNumbers) {
    const value = rawTurn[field];
    if (value !== undefined && !isFiniteNumber(value)) {
      errors.push(`${label}.${field} must be a finite number.`);
    }
  }
  const positiveOptionalNumbers = [
    'durationMs',
    'adaptationWindowMs',
    'measureWindowMs',
    'groundTruthF0Hz',
  ] as const;
  for (const field of positiveOptionalNumbers) {
    const value = rawTurn[field];
    if (value !== undefined && (!isFiniteNumber(value) || value <= 0)) {
      errors.push(`${label}.${field} must be a positive finite number.`);
    }
  }
  if (
    rawTurn.expectedSpeakerGender !== undefined &&
    !isGender(rawTurn.expectedSpeakerGender)
  ) {
    errors.push(`${label}.expectedSpeakerGender is invalid.`);
  }
  if (
    rawTurn.speakerId !== undefined &&
    typeof rawTurn.speakerId !== 'string'
  ) {
    errors.push(`${label}.speakerId must be a string.`);
  }
  if (rawTurn.ttsText !== undefined && typeof rawTurn.ttsText !== 'string') {
    errors.push(`${label}.ttsText must be a string.`);
  }
  if (rawTurn.notes !== undefined && typeof rawTurn.notes !== 'string') {
    errors.push(`${label}.notes must be a string.`);
  }
  if (
    rawTurn.isQuietRoomSingleTalk !== undefined &&
    typeof rawTurn.isQuietRoomSingleTalk !== 'boolean'
  ) {
    errors.push(`${label}.isQuietRoomSingleTalk must be a boolean.`);
  }
  if (rawTurn.phoneticMeta !== undefined) {
    validatePhoneticMeta(rawTurn.phoneticMeta, label, errors);
  }
}

export function validateCorpusManifest(
  raw: unknown
): { ok: true; manifest: TabletopCorpusManifest } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return { ok: false, errors: ['Tabletop manifest must be a JSON object.'] };
  }
  if (raw.schemaVersion !== 1) {
    errors.push('schemaVersion must equal 1.');
  }
  if (raw.sampleRateHz !== SAMPLE_RATE_HZ) {
    errors.push(`sampleRateHz must equal ${SAMPLE_RATE_HZ}.`);
  }
  if (!isNonEmptyString(raw.name)) {
    errors.push('name must be a non-empty string.');
  }
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    errors.push('description must be a string.');
  }
  if (raw.buildVersion !== undefined && typeof raw.buildVersion !== 'string') {
    errors.push('buildVersion must be a string.');
  }
  if (raw.stageLabel !== undefined && typeof raw.stageLabel !== 'string') {
    errors.push('stageLabel must be a string.');
  }
  if (raw.aecBackend !== undefined && !isAecBackend(raw.aecBackend)) {
    errors.push('aecBackend is invalid.');
  }
  if (
    raw.defaultLiveModel !== undefined &&
    (typeof raw.defaultLiveModel !== 'string' ||
      !isLiveModelId(raw.defaultLiveModel))
  ) {
    errors.push('defaultLiveModel is invalid.');
  }
  if (
    raw.defaultAmbientDba !== undefined &&
    !isFiniteNumber(raw.defaultAmbientDba)
  ) {
    errors.push('defaultAmbientDba must be a finite number.');
  }
  if (!Array.isArray(raw.turns)) {
    errors.push('turns must be an array.');
  } else if (raw.turns.length === 0) {
    errors.push('turns must contain at least one turn.');
  } else {
    const seenTurnIds = new Set<string>();
    raw.turns.forEach((turn, index) => {
      validateManifestTurn(turn, index, seenTurnIds, errors);
    });
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, manifest: raw as unknown as TabletopCorpusManifest };
}

// MARK: - File path containment

/**
 * Resolves a path relative to (or explicitly inside) `baseDir`, rejecting any
 * traversal or symlink escape outside the directory.
 */
function resolveContainedPath(
  baseDir: string,
  rawPath: string,
  label: string
): string {
  const root = path.resolve(baseDir);
  if (!rawPath || rawPath.includes('\0')) {
    throw new Error(`Invalid ${label} path "${rawPath}".`);
  }
  const candidate = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(root, rawPath);
  if (candidate !== root && !candidate.startsWith(root + path.sep)) {
    throw new Error(
      `${label} path "${rawPath}" escapes the base directory (path traversal rejected).`
    );
  }
  if (fs.existsSync(candidate)) {
    const realRoot = fs.realpathSync(root);
    const realCandidate = fs.realpathSync(candidate);
    if (
      realCandidate !== realRoot &&
      !realCandidate.startsWith(realRoot + path.sep)
    ) {
      throw new Error(
        `${label} path "${rawPath}" resolves outside the base directory (path traversal rejected).`
      );
    }
  }
  return candidate;
}

function readFileBuffer(filePath: string, label: string): Buffer {
  try {
    return fs.readFileSync(filePath);
  } catch (err) {
    throw new Error(
      `Failed to read ${label}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

// MARK: - Stage E telemetry folder

function telemetrySourceError(source: string, line: number, message: string): never {
  throw new Error(`${source} line ${line}: ${message}`);
}

function telemetryError(line: number, message: string): never {
  telemetrySourceError('telemetry.jsonl', line, message);
}

function validateTurnMarkerEvent(
  raw: unknown,
  source: string,
  line: number
): StageETurnMarkerEvent {
  if (!isRecord(raw)) {
    telemetrySourceError(source, line, 'event must be a JSON object.');
  }
  if (raw.type !== 'turn_marker') {
    telemetrySourceError(source, line, 'turn_marker event type must be "turn_marker".');
  }
  if (!isNonEmptyString(raw.turnId)) {
    telemetrySourceError(source, line, 'turn_marker turnId is required.');
  }
  if (!isTabletopSubcorpus(raw.subcorpus)) {
    telemetrySourceError(source, line, 'turn_marker subcorpus is invalid.');
  }
  if (!isTabletopLang(raw.lang)) {
    telemetrySourceError(source, line, 'turn_marker lang is invalid.');
  }
  if (raw.partnerLang !== undefined && !isPartnerLanguage(raw.partnerLang)) {
    telemetrySourceError(source, line, 'turn_marker partnerLang is invalid.');
  }
  if (!isTabletopSide(raw.side)) {
    telemetrySourceError(source, line, 'turn_marker side is invalid.');
  }
  if (!isFiniteNumber(raw.asymmetryDb)) {
    telemetrySourceError(source, line, 'turn_marker asymmetryDb is required.');
  }
  if (!isFiniteNumber(raw.startMs) || raw.startMs < 0) {
    telemetrySourceError(source, line, 'turn_marker startMs must be >= 0.');
  }
  if (!isFiniteNumber(raw.endMs) || raw.endMs <= raw.startMs) {
    telemetrySourceError(source, line, 'turn_marker endMs must be > startMs.');
  }
  if (typeof raw.referenceText !== 'string') {
    telemetrySourceError(source, line, 'turn_marker referenceText must be a string.');
  }
  if (raw.ambientDba !== undefined && !isFiniteNumber(raw.ambientDba)) {
    telemetrySourceError(source, line, '"ambientDba" must be a finite number.');
  }
  if (raw.hypothesisText !== undefined && typeof raw.hypothesisText !== 'string') {
    telemetrySourceError(source, line, '"hypothesisText" must be a string.');
  }
  if (raw.speakerId !== undefined && typeof raw.speakerId !== 'string') {
    telemetrySourceError(source, line, '"speakerId" must be a string.');
  }
  if (raw.expectedSpeakerGender !== undefined && !isGender(raw.expectedSpeakerGender)) {
    telemetrySourceError(source, line, 'turn_marker expectedSpeakerGender is invalid.');
  }
  for (const field of [
    'groundTruthF0Hz',
    'expectedDbfs',
    'overlapOffsetMs',
    'sttLatencyMs',
    'e2eLatencyMs',
  ] as const) {
    if (raw[field] !== undefined && !isFiniteNumber(raw[field])) {
      telemetrySourceError(source, line, `"${field}" must be a finite number.`);
    }
  }
  if (raw.phoneticMeta !== undefined) {
    const errors: string[] = [];
    validatePhoneticMeta(raw.phoneticMeta, `line ${line}`, errors);
    if (errors.length > 0) telemetrySourceError(source, line, errors.join('; '));
  }
  return raw as unknown as StageETurnMarkerEvent;
}

function validateOptionalString(
  obj: Record<string, unknown>,
  field: string,
  line: number
): void {
  if (obj[field] !== undefined && typeof obj[field] !== 'string') {
    telemetryError(line, `"${field}" must be a string.`);
  }
}

function validateOptionalFiniteNumber(
  obj: Record<string, unknown>,
  field: string,
  line: number
): void {
  if (obj[field] !== undefined && !isFiniteNumber(obj[field])) {
    telemetryError(line, `"${field}" must be a finite number.`);
  }
}

function validateTelemetryEvent(
  raw: unknown,
  line: number
): StageETelemetryEvent {
  if (!isRecord(raw)) telemetryError(line, 'event must be a JSON object.');
  const type = raw.type;
  if (typeof type !== 'string') {
    telemetryError(line, 'event is missing a string "type".');
  }
  switch (type) {
    case 'session_header': {
      if (raw.schemaVersion !== 1) telemetryError(line, 'session_header schemaVersion must be 1.');
      if (!isNonEmptyString(raw.sessionId)) telemetryError(line, 'session_header sessionId is required.');
      if (!isNonEmptyString(raw.recordedAt)) telemetryError(line, 'session_header recordedAt is required.');
      if (!isNonEmptyString(raw.buildVersion)) telemetryError(line, 'session_header buildVersion is required.');
      if (!isNonEmptyString(raw.stageLabel)) telemetryError(line, 'session_header stageLabel is required.');
      if (!isAecBackend(raw.aecBackend)) telemetryError(line, 'session_header aecBackend is invalid.');
      if (raw.sampleRateHz !== SAMPLE_RATE_HZ) {
        telemetryError(line, `session_header sampleRateHz must be ${SAMPLE_RATE_HZ}.`);
      }
      validateOptionalString(raw, 'deviceModel', line);
      validateOptionalString(raw, 'iosVersion', line);
      validateOptionalString(raw, 'captureProfile', line);
      validateOptionalFiniteNumber(raw, 'dspDelayMs', line);
      if (!isRecord(raw.files)) telemetryError(line, 'session_header files must be an object.');
      if (!isNonEmptyString(raw.files.processedWav)) {
        telemetryError(line, 'session_header files.processedWav is required.');
      }
      for (const field of [
        'postVpioRawWav',
        'measurementRawWav',
        'ttsReferenceWav',
      ] as const) {
        const value = raw.files[field];
        if (value !== undefined && !isNonEmptyString(value)) {
          telemetryError(line, `session_header files.${field} must be a non-empty string.`);
        }
      }
      break;
    }
    case 'turn_marker': {
      validateTurnMarkerEvent(raw, 'telemetry.jsonl', line);
      break;
    }
    case 'audio_frame': {
      if (!isFiniteNumber(raw.seq)) telemetryError(line, 'audio_frame seq is required.');
      if (!isFiniteNumber(raw.tsMs)) telemetryError(line, 'audio_frame tsMs is required.');
      if (!isFiniteNumber(raw.rms)) telemetryError(line, 'audio_frame rms is required.');
      if (typeof raw.isPlaybackActive !== 'boolean') {
        telemetryError(line, 'audio_frame isPlaybackActive must be a boolean.');
      }
      validateOptionalFiniteNumber(raw, 'medRms', line);
      validateOptionalFiniteNumber(raw, 'sileroProb', line);
      validateOptionalFiniteNumber(raw, 'levelerGainDb', line);
      if (raw.isVpioConverged !== undefined && typeof raw.isVpioConverged !== 'boolean') {
        telemetryError(line, 'audio_frame isVpioConverged must be a boolean.');
      }
      if (raw.isImpulseClamped !== undefined && typeof raw.isImpulseClamped !== 'boolean') {
        telemetryError(line, 'audio_frame isImpulseClamped must be a boolean.');
      }
      break;
    }
    case 'tts_playout': {
      if (!isNonEmptyString(raw.turnId)) telemetryError(line, 'tts_playout turnId is required.');
      if (typeof raw.ttsText !== 'string') telemetryError(line, 'tts_playout ttsText must be a string.');
      if (!isFiniteNumber(raw.startedAtMs)) telemetryError(line, 'tts_playout startedAtMs is required.');
      if (!isFiniteNumber(raw.endedAtMs) || raw.endedAtMs < raw.startedAtMs) {
        telemetryError(line, 'tts_playout endedAtMs must be >= startedAtMs.');
      }
      if (
        raw.isQuietRoomSingleTalk !== undefined &&
        typeof raw.isQuietRoomSingleTalk !== 'boolean'
      ) {
        telemetryError(line, 'tts_playout isQuietRoomSingleTalk must be a boolean.');
      }
      validateOptionalFiniteNumber(raw, 'adaptationWindowMs', line);
      validateOptionalFiniteNumber(raw, 'measureWindowMs', line);
      if (raw.phantomSttTokens !== undefined && !isStringArray(raw.phantomSttTokens)) {
        telemetryError(line, 'tts_playout phantomSttTokens must be a string array.');
      }
      break;
    }
    case 'barge_in_duck': {
      if (!isNonEmptyString(raw.turnId)) telemetryError(line, 'barge_in_duck turnId is required.');
      for (const field of ['speechOnsetMs', 'duckAppliedMs', 'latencyMs'] as const) {
        if (!isFiniteNumber(raw[field])) {
          telemetryError(line, `barge_in_duck ${field} is required.`);
        }
      }
      if (raw.tier !== 'A' && raw.tier !== 'B') {
        telemetryError(line, 'barge_in_duck tier must be "A" or "B".');
      }
      break;
    }
    case 'echo_shield_event': {
      if (!isFiniteNumber(raw.tsMs)) telemetryError(line, 'echo_shield_event tsMs is required.');
      if (typeof raw.halfDuplexFallbackEngaged !== 'boolean') {
        telemetryError(line, 'echo_shield_event halfDuplexFallbackEngaged must be a boolean.');
      }
      validateOptionalString(raw, 'turnId', line);
      validateOptionalString(raw, 'reason', line);
      break;
    }
    case 'system_sample': {
      if (!isFiniteNumber(raw.tsMs)) telemetryError(line, 'system_sample tsMs is required.');
      if (!isFiniteNumber(raw.cpuPct)) telemetryError(line, 'system_sample cpuPct is required.');
      if (typeof raw.thermalState !== 'string' || !VALID_THERMAL_STATES.has(raw.thermalState)) {
        telemetryError(line, 'system_sample thermalState is invalid.');
      }
      break;
    }
    default:
      telemetryError(line, `unknown telemetry event type "${type}".`);
  }
  return raw as unknown as StageETelemetryEvent;
}

function slicePcmByTimelineMs(
  pcm: Buffer,
  startMs: number,
  endMs: number
): Buffer {
  const totalSamples = Math.floor(pcm.length / 2);
  const startSample = Math.max(
    0,
    Math.min(totalSamples, Math.round((startMs / 1000) * SAMPLE_RATE_HZ))
  );
  const endSample = Math.max(
    startSample,
    Math.min(totalSamples, Math.round((endMs / 1000) * SAMPLE_RATE_HZ))
  );
  return Buffer.from(pcm.subarray(startSample * 2, endSample * 2));
}

function toFrameTelemetry(event: StageEAudioFrameEvent): Kpa2FrameTelemetry {
  return {
    sileroSpeechProb: clampFinite(event.sileroProb ?? 0, 0, 1),
    levelerGainDb: clampFinite(event.levelerGainDb ?? 0, -32, 31.75),
    isPlaybackActive: event.isPlaybackActive,
    isVpioConverged: event.isVpioConverged === true,
    isImpulseClamped: event.isImpulseClamped === true,
  };
}

function buildTurnFrameTelemetry(
  pcmBytes: number,
  startMs: number,
  endMs: number,
  audioFrames: readonly StageEAudioFrameEvent[]
): Kpa2FrameTelemetry[] | undefined {
  const frameCount = Math.ceil(pcmBytes / (20 * BYTES_PER_MS_16K_MONO_PCM16));
  if (frameCount <= 0) return undefined;
  const inRange = audioFrames
    .filter((frame) => frame.tsMs >= startMs && frame.tsMs < endMs)
    .sort((a, b) => a.tsMs - b.tsMs);
  if (inRange.length === 0) return undefined;
  const slots: Array<Kpa2FrameTelemetry | undefined> = new Array(frameCount);
  for (const event of inRange) {
    const idx = Math.min(
      frameCount - 1,
      Math.max(0, Math.floor((event.tsMs - startMs) / 20))
    );
    slots[idx] = toFrameTelemetry(event);
  }
  const resolved: Kpa2FrameTelemetry[] = [];
  let lastDefined: Kpa2FrameTelemetry | undefined;
  for (let i = 0; i < frameCount; i += 1) {
    const slot = slots[i];
    if (slot) {
      lastDefined = slot;
      resolved.push({ ...slot });
    } else if (lastDefined) {
      resolved.push({ ...lastDefined });
    } else {
      resolved.push({
        sileroSpeechProb: 0,
        levelerGainDb: 0,
        isPlaybackActive: false,
        isVpioConverged: false,
        isImpulseClamped: false,
      });
    }
  }
  // Back-fill leading frames with the first defined telemetry entry.
  const firstDefined = inRange.length > 0 ? toFrameTelemetry(inRange[0]!) : null;
  if (firstDefined) {
    let firstDefinedIndex = -1;
    for (let i = 0; i < frameCount; i += 1) {
      if (slots[i]) {
        firstDefinedIndex = i;
        break;
      }
    }
    if (firstDefinedIndex > 0) {
      for (let i = 0; i < firstDefinedIndex; i += 1) {
        resolved[i] = { ...firstDefined };
      }
    }
  }
  return resolved;
}

export interface StageETurnsOptions {
  turnsPath?: string;
  turnsOffsetMs?: number;
}

function parseTurnsFile(
  turnsPath: string,
  turnsOffsetMs: number,
  baseDir?: string
): StageETurnMarkerEvent[] {
  if (!isFiniteNumber(turnsOffsetMs)) {
    throw new Error(
      `Invalid --turns-offset-ms value: ${String(turnsOffsetMs)}.`
    );
  }
  const cwdResolved = path.resolve(turnsPath);
  const baseResolved =
    baseDir !== undefined && !path.isAbsolute(turnsPath)
      ? path.resolve(baseDir, turnsPath)
      : cwdResolved;
  const resolvedTurnsPath =
    fs.existsSync(cwdResolved) || !fs.existsSync(baseResolved)
      ? cwdResolved
      : baseResolved;
  if (
    !fs.existsSync(resolvedTurnsPath) ||
    !fs.statSync(resolvedTurnsPath).isFile()
  ) {
    throw new Error(`Turns file not found: ${turnsPath}`);
  }
  const rawText = fs.readFileSync(resolvedTurnsPath, 'utf8');
  const lines = rawText.split(/\r?\n/);
  const markers: StageETurnMarkerEvent[] = [];
  const seenTurnIds = new Set<string>();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]?.trim() ?? '';
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new Error(
        `turns.jsonl line ${i + 1}: invalid JSON (${
          err instanceof Error ? err.message : String(err)
        })`
      );
    }
    const marker = validateTurnMarkerEvent(parsed, 'turns.jsonl', i + 1);
    const startMs = marker.startMs + turnsOffsetMs;
    const endMs = marker.endMs + turnsOffsetMs;
    if (!Number.isFinite(startMs) || startMs < 0) {
      throw new Error(
        `turns.jsonl line ${i + 1}: turn_marker "${marker.turnId}" startMs ${startMs} must be >= 0 after applying turnsOffsetMs ${turnsOffsetMs}.`
      );
    }
    if (!Number.isFinite(endMs) || endMs <= startMs) {
      throw new Error(
        `turns.jsonl line ${i + 1}: turn_marker "${marker.turnId}" endMs ${endMs} must be > startMs ${startMs} after applying turnsOffsetMs ${turnsOffsetMs}.`
      );
    }
    if (seenTurnIds.has(marker.turnId)) {
      throw new Error(
        `turns.jsonl line ${i + 1}: duplicate turn_marker turnId "${marker.turnId}".`
      );
    }
    seenTurnIds.add(marker.turnId);
    markers.push({ ...marker, startMs, endMs });
  }
  return markers;
}

export function loadStageESessionFolder(
  folderPath: string,
  options: StageETurnsOptions = {}
): IngestedTabletopSession {
  const turnsOffsetMs = options.turnsOffsetMs ?? 0;
  if (!isFiniteNumber(turnsOffsetMs)) {
    throw new Error(
      `Invalid --turns-offset-ms value: ${String(options.turnsOffsetMs)}.`
    );
  }
  const root = path.resolve(folderPath);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`Stage E session folder not found: ${folderPath}`);
  }
  const telemetryPath = resolveContainedPath(root, 'telemetry.jsonl', 'telemetry');
  if (!fs.existsSync(telemetryPath)) {
    throw new Error(
      `Stage E session folder is missing telemetry.jsonl: ${folderPath}`
    );
  }
  const rawText = fs.readFileSync(telemetryPath, 'utf8');
  const events: StageETelemetryEvent[] = [];
  const lines = rawText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]?.trim() ?? '';
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new Error(
        `telemetry.jsonl line ${i + 1}: invalid JSON (${
          err instanceof Error ? err.message : String(err)
        })`
      );
    }
    events.push(validateTelemetryEvent(parsed, i + 1));
  }

  const header = events.find(
    (event): event is StageESessionHeader => event.type === 'session_header'
  );
  if (!header) {
    throw new Error('telemetry.jsonl is missing a session_header event.');
  }
  if (header.schemaVersion !== 1) {
    throw new Error(
      `Unsupported Stage E session schemaVersion ${String(header.schemaVersion)}; expected 1.`
    );
  }

  const warnings: string[] = [];
  const loadWavChannel = (
    relPath: string,
    label: string
  ): Buffer => {
    const wavPath = resolveContainedPath(root, relPath, label);
    const parsed = parseMultiChannelWav(readFileBuffer(wavPath, label));
    if (parsed.channels > 1) {
      warnings.push(
        `${label} "${relPath}" has ${parsed.channels} channels; using channel 0.`
      );
    }
    return parsed.channelPcm16[0] ?? Buffer.alloc(0);
  };

  const sessionProcessedPcm16 = loadWavChannel(
    header.files.processedWav,
    'processedWav'
  );
  const sessionPostVpioRawPcm16 = header.files.postVpioRawWav
    ? loadWavChannel(header.files.postVpioRawWav, 'postVpioRawWav')
    : undefined;
  const sessionMeasurementRawPcm16 = header.files.measurementRawWav
    ? loadWavChannel(header.files.measurementRawWav, 'measurementRawWav')
    : undefined;
  const sessionTtsReferencePcm16 = header.files.ttsReferenceWav
    ? loadWavChannel(header.files.ttsReferenceWav, 'ttsReferenceWav')
    : undefined;

  const telemetryTurnMarkers = events.filter(
    (event): event is StageETurnMarkerEvent => event.type === 'turn_marker'
  );
  const turnsFileMarkers =
    options.turnsPath !== undefined
      ? parseTurnsFile(options.turnsPath, turnsOffsetMs, root)
      : [];
  if (telemetryTurnMarkers.length === 0 && options.turnsPath === undefined) {
    throw new Error(
      'telemetry.jsonl contains zero turn_marker events; pass --turns <rig-script.jsonl> to supply the rig ground-truth turns.'
    );
  }
  const turnMarkers: StageETurnMarkerEvent[] = [
    ...telemetryTurnMarkers,
    ...turnsFileMarkers,
  ];
  if (turnMarkers.length === 0) {
    throw new Error(
      'No turn_marker events found in telemetry.jsonl or turns file; pass --turns <rig-script.jsonl> with at least one turn_marker line.'
    );
  }
  const seenTurnIds = new Set<string>();
  for (const marker of turnMarkers) {
    if (seenTurnIds.has(marker.turnId)) {
      throw new Error(
        `Duplicate turn_marker turnId "${marker.turnId}" across telemetry.jsonl and --turns input.`
      );
    }
    seenTurnIds.add(marker.turnId);
  }
  const audioFrames = events.filter(
    (event): event is StageEAudioFrameEvent => event.type === 'audio_frame'
  );
  const ttsPlayouts = events.filter(
    (event): event is StageETtsPlayoutEvent => event.type === 'tts_playout'
  );
  const bargeInDucks = events.filter(
    (event): event is StageEBargeInDuckEvent => event.type === 'barge_in_duck'
  );
  const echoShieldEvents = events.filter(
    (event): event is StageEEchoShieldEvent => event.type === 'echo_shield_event'
  );
  const systemSamples = events.filter(
    (event): event is StageESystemSampleEvent => event.type === 'system_sample'
  );

  const processedDurationMs =
    (sessionProcessedPcm16.length / BYTES_PER_MS_16K_MONO_PCM16) || 0;

  const turns: IngestedTabletopTurn[] = turnMarkers.map((marker) => {
    const clampedStartMs = Math.max(
      0,
      Math.min(processedDurationMs, marker.startMs)
    );
    const clampedEndMs = Math.max(
      clampedStartMs,
      Math.min(processedDurationMs, marker.endMs)
    );
    if (marker.endMs > processedDurationMs + 0.5) {
      warnings.push(
        `turn "${marker.turnId}" endMs ${marker.endMs} exceeds processed audio duration ${Math.round(processedDurationMs)} ms; clamped to available audio (${Math.round(clampedEndMs)} ms).`
      );
    }
    const pcm16 = slicePcmByTimelineMs(
      sessionProcessedPcm16,
      clampedStartMs,
      clampedEndMs
    );
    const postVpioRawPcm16 = sessionPostVpioRawPcm16
      ? slicePcmByTimelineMs(
          sessionPostVpioRawPcm16,
          clampedStartMs,
          clampedEndMs
        )
      : undefined;
    const measurementRawPcm16 = sessionMeasurementRawPcm16
      ? slicePcmByTimelineMs(
          sessionMeasurementRawPcm16,
          clampedStartMs,
          clampedEndMs
        )
      : undefined;
    const ttsReferencePcm16 = sessionTtsReferencePcm16
      ? slicePcmByTimelineMs(
          sessionTtsReferencePcm16,
          clampedStartMs,
          clampedEndMs
        )
      : undefined;
    const frameTelemetry = buildTurnFrameTelemetry(
      pcm16.length,
      clampedStartMs,
      clampedEndMs,
      audioFrames
    );
    const playout = ttsPlayouts.find((p) => p.turnId === marker.turnId);
    const speakerId =
      isNonEmptyString(marker.speakerId)
        ? marker.speakerId
        : marker.side === 'far'
          ? 'far'
          : 'near';
    return {
      turnId: marker.turnId,
      subcorpus: marker.subcorpus,
      lang: marker.lang,
      partnerLang: marker.partnerLang ?? defaultPartnerLang(marker.lang),
      side: marker.side,
      asymmetryDb: marker.asymmetryDb,
      ambientDba: marker.ambientDba ?? null,
      startMs: clampedStartMs,
      endMs: clampedEndMs,
      durationMs: clampedEndMs - clampedStartMs,
      referenceText: marker.referenceText,
      ...(marker.hypothesisText !== undefined
        ? { recordedHypothesisText: marker.hypothesisText }
        : {}),
      speakerId,
      ...(marker.expectedSpeakerGender !== undefined
        ? { expectedSpeakerGender: marker.expectedSpeakerGender }
        : {}),
      ...(marker.groundTruthF0Hz !== undefined
        ? { groundTruthF0Hz: marker.groundTruthF0Hz }
        : {}),
      ...(marker.expectedDbfs !== undefined
        ? { expectedDbfs: marker.expectedDbfs }
        : {}),
      ...(marker.overlapOffsetMs !== undefined
        ? { overlapOffsetMs: marker.overlapOffsetMs }
        : {}),
      ...(playout && playout.isQuietRoomSingleTalk !== undefined
        ? { isQuietRoomSingleTalk: playout.isQuietRoomSingleTalk }
        : {}),
      ...(playout && playout.adaptationWindowMs !== undefined
        ? { adaptationWindowMs: playout.adaptationWindowMs }
        : {}),
      ...(playout && playout.measureWindowMs !== undefined
        ? { measureWindowMs: playout.measureWindowMs }
        : {}),
      ...(playout ? { ttsText: playout.ttsText } : {}),
      ...(marker.phoneticMeta !== undefined
        ? { phoneticMeta: marker.phoneticMeta }
        : {}),
      pcm16,
      ...(postVpioRawPcm16 ? { postVpioRawPcm16 } : {}),
      ...(measurementRawPcm16 ? { measurementRawPcm16 } : {}),
      ...(ttsReferencePcm16 ? { ttsReferencePcm16 } : {}),
      ...(frameTelemetry ? { frameTelemetry } : {}),
      ...(marker.sttLatencyMs !== undefined
        ? { recordedSttLatencyMs: marker.sttLatencyMs }
        : {}),
      ...(marker.e2eLatencyMs !== undefined
        ? { recordedE2eLatencyMs: marker.e2eLatencyMs }
        : {}),
    };
  });

  const metadata: IngestedSessionMetadata = {
    sourceKind: 'stage_e_folder',
    sourcePath: folderPath,
    sessionId: header.sessionId,
    recordedAt: header.recordedAt,
    buildVersion: header.buildVersion,
    stageLabel: header.stageLabel,
    aecBackend: header.aecBackend,
    ...(header.deviceModel !== undefined
      ? { deviceModel: header.deviceModel }
      : {}),
    ...(header.iosVersion !== undefined
      ? { iosVersion: header.iosVersion }
      : {}),
    ...(header.captureProfile !== undefined
      ? { captureProfile: header.captureProfile }
      : {}),
    sampleRateHz: SAMPLE_RATE_HZ,
    ...(header.dspDelayMs !== undefined ? { dspDelayMs: header.dspDelayMs } : {}),
  };

  return {
    metadata,
    turns,
    ttsPlayouts,
    bargeInDucks,
    echoShieldEvents,
    systemSamples,
    sessionProcessedPcm16,
    ...(sessionPostVpioRawPcm16
      ? { sessionPostVpioRawPcm16 }
      : {}),
    ...(sessionMeasurementRawPcm16
      ? { sessionMeasurementRawPcm16 }
      : {}),
    sessionAudioFrames: audioFrames,
    warnings,
  };
}

// MARK: - Scripted manifest loader

function loadMonoWavTrack(
  rootDir: string,
  relPath: string,
  label: string
): Buffer {
  const wavPath = resolveContainedPath(rootDir, relPath, label);
  const parsed = parseMultiChannelWav(readFileBuffer(wavPath, label));
  if (parsed.channels !== 1) {
    throw new Error(
      `${label} "${relPath}" must be mono (1 channel), got ${parsed.channels}.`
    );
  }
  return parsed.channelPcm16[0] ?? Buffer.alloc(0);
}

function loadStereoWavTrack(
  rootDir: string,
  relPath: string,
  label: string
): [Buffer, Buffer] {
  const wavPath = resolveContainedPath(rootDir, relPath, label);
  const parsed = parseMultiChannelWav(readFileBuffer(wavPath, label));
  if (parsed.channels !== 2) {
    throw new Error(
      `${label} "${relPath}" must be 2-channel stereo, got ${parsed.channels} channel(s).`
    );
  }
  return [
    parsed.channelPcm16[0] ?? Buffer.alloc(0),
    parsed.channelPcm16[1] ?? Buffer.alloc(0),
  ];
}

function synthesizeManifestTurn(
  rootDir: string,
  turn: TabletopManifestTurn,
  startMs: number,
  manifest: TabletopCorpusManifest,
  warnings: string[]
): {
  ingested: IngestedTabletopTurn;
  playout: StageETtsPlayoutEvent | null;
} {
  const tracks: Array<{ pcm16: Buffer; gainDb?: number; offsetMs?: number }> = [];
  switch (turn.sourceMode) {
    case 'stereo_wav': {
      if (!turn.stereoWav) {
        throw new Error(`Turn "${turn.turnId}" is missing stereoWav.`);
      }
      const [nearPcm, farPcm] = loadStereoWavTrack(
        rootDir,
        turn.stereoWav,
        `turn "${turn.turnId}" stereoWav`
      );
      tracks.push({ pcm16: nearPcm, gainDb: 0 });
      tracks.push({ pcm16: farPcm, gainDb: turn.asymmetryDb });
      break;
    }
    case 'dual_mono_wavs': {
      if (!turn.nearWav || !turn.farWav) {
        throw new Error(
          `Turn "${turn.turnId}" requires both nearWav and farWav.`
        );
      }
      const nearPcm = loadMonoWavTrack(
        rootDir,
        turn.nearWav,
        `turn "${turn.turnId}" nearWav`
      );
      const farPcm = loadMonoWavTrack(
        rootDir,
        turn.farWav,
        `turn "${turn.turnId}" farWav`
      );
      tracks.push({ pcm16: nearPcm, gainDb: 0 });
      tracks.push({ pcm16: farPcm, gainDb: turn.asymmetryDb });
      break;
    }
    case 'mono_wav': {
      if (!turn.monoWav) {
        throw new Error(`Turn "${turn.turnId}" is missing monoWav.`);
      }
      const monoPcm = loadMonoWavTrack(
        rootDir,
        turn.monoWav,
        `turn "${turn.turnId}" monoWav`
      );
      // A mono_wav fixture is already a single recorded capture: keep raw level.
      tracks.push({ pcm16: monoPcm, gainDb: 0 });
      break;
    }
  }
  if (turn.ambientWav) {
    const ambientPcm = loadMonoWavTrack(
      rootDir,
      turn.ambientWav,
      `turn "${turn.turnId}" ambientWav`
    );
    tracks.push({ pcm16: ambientPcm, gainDb: turn.ambientGainDb ?? 0 });
  }
  const mixed = mixPcm16Tracks(tracks, SAMPLE_RATE_HZ);
  if (mixed.clippedSamples > 0) {
    warnings.push(
      `turn "${turn.turnId}": mixing clipped ${mixed.clippedSamples} sample(s).`
    );
  }
  const ttsReferencePcm16 = turn.ttsReferenceWav
    ? loadMonoWavTrack(
        rootDir,
        turn.ttsReferenceWav,
        `turn "${turn.turnId}" ttsReferenceWav`
      )
    : undefined;
  const measurementRawPcm16 = turn.measurementRawWav
    ? loadMonoWavTrack(
        rootDir,
        turn.measurementRawWav,
        `turn "${turn.turnId}" measurementRawWav`
      )
    : undefined;
  const postVpioRawPcm16 = turn.postVpioRawWav
    ? loadMonoWavTrack(
        rootDir,
        turn.postVpioRawWav,
        `turn "${turn.turnId}" postVpioRawWav`
      )
    : undefined;
  const actualDurationMs =
    mixed.pcm16.length / BYTES_PER_MS_16K_MONO_PCM16;
  let mixedPcm16 = mixed.pcm16;
  const durationMs = turn.durationMs ?? actualDurationMs;
  if (turn.durationMs !== undefined) {
    const targetSampleCount = Math.round(
      (turn.durationMs * SAMPLE_RATE_HZ) / 1000
    );
    const targetBytes = targetSampleCount * 2;
    if (mixedPcm16.length !== targetBytes) {
      const padded = mixedPcm16.length < targetBytes;
      if (Math.abs(actualDurationMs - turn.durationMs) > 20) {
        warnings.push(
          `turn "${turn.turnId}": explicit durationMs ${turn.durationMs} differs from mixed audio duration ${actualDurationMs.toFixed(2)} ms by more than 20 ms; ${
            padded ? 'padded with silence' : 'truncated'
          } to ${targetBytes} bytes (${targetSampleCount} samples).`
        );
      }
      if (padded) {
        const buffer = Buffer.alloc(targetBytes);
        mixedPcm16.copy(buffer, 0, 0, mixedPcm16.length);
        mixedPcm16 = buffer;
      } else {
        mixedPcm16 = Buffer.from(mixedPcm16.subarray(0, targetBytes));
      }
    }
  }
  const hasPlayout =
    turn.ttsText !== undefined || turn.isQuietRoomSingleTalk === true;
  const ttsDurationMs =
    ttsReferencePcm16 && ttsReferencePcm16.length > 0
      ? ttsReferencePcm16.length / BYTES_PER_MS_16K_MONO_PCM16
      : durationMs;
  let placedStartMs = startMs;
  if (hasPlayout && turn.overlapOffsetMs !== undefined) {
    const minStartMs = Math.max(0, ttsDurationMs + turn.overlapOffsetMs);
    if (placedStartMs < minStartMs) {
      const previousStartMs = placedStartMs;
      placedStartMs = minStartMs;
      warnings.push(
        `turn "${turn.turnId}": advanced startMs from ${previousStartMs} ms to ${placedStartMs} ms so overlapOffsetMs ${turn.overlapOffsetMs} keeps ttsStartedAtMs >= 0.`
      );
    }
  }
  const endMs = placedStartMs + durationMs;
  const speakerId = isNonEmptyString(turn.speakerId)
    ? turn.speakerId
    : turn.side === 'far'
      ? 'far'
      : 'near';

  const ingested: IngestedTabletopTurn = {
    turnId: turn.turnId,
    subcorpus: turn.subcorpus,
    lang: turn.lang,
    partnerLang: turn.partnerLang ?? defaultPartnerLang(turn.lang),
    side: turn.side,
    asymmetryDb: turn.asymmetryDb,
    ambientDba: turn.ambientDba ?? manifest.defaultAmbientDba ?? null,
    startMs: placedStartMs,
    endMs,
    durationMs,
    referenceText: turn.referenceText,
    speakerId,
    ...(turn.expectedSpeakerGender !== undefined
      ? { expectedSpeakerGender: turn.expectedSpeakerGender }
      : {}),
    ...(turn.groundTruthF0Hz !== undefined
      ? { groundTruthF0Hz: turn.groundTruthF0Hz }
      : {}),
    ...(turn.expectedDbfs !== undefined
      ? { expectedDbfs: turn.expectedDbfs }
      : {}),
    ...(turn.overlapOffsetMs !== undefined
      ? { overlapOffsetMs: turn.overlapOffsetMs }
      : {}),
    ...(turn.isQuietRoomSingleTalk !== undefined
      ? { isQuietRoomSingleTalk: turn.isQuietRoomSingleTalk }
      : {}),
    ...(turn.adaptationWindowMs !== undefined
      ? { adaptationWindowMs: turn.adaptationWindowMs }
      : {}),
    ...(turn.measureWindowMs !== undefined
      ? { measureWindowMs: turn.measureWindowMs }
      : {}),
    ...(turn.ttsText !== undefined ? { ttsText: turn.ttsText } : {}),
    ...(turn.phoneticMeta !== undefined
      ? { phoneticMeta: turn.phoneticMeta }
      : {}),
    pcm16: mixedPcm16,
    ...(postVpioRawPcm16 ? { postVpioRawPcm16 } : {}),
    ...(measurementRawPcm16 ? { measurementRawPcm16 } : {}),
    ...(ttsReferencePcm16 ? { ttsReferencePcm16 } : {}),
  };

  let playout: StageETtsPlayoutEvent | null = null;
  if (hasPlayout) {
    let startedAtMs: number;
    let endedAtMs: number;
    if (turn.overlapOffsetMs !== undefined) {
      endedAtMs = placedStartMs - turn.overlapOffsetMs;
      startedAtMs = endedAtMs - ttsDurationMs;
    } else {
      startedAtMs = placedStartMs;
      endedAtMs = startedAtMs + ttsDurationMs;
    }
    playout = {
      type: 'tts_playout',
      turnId: turn.turnId,
      ttsText: turn.ttsText ?? turn.referenceText,
      startedAtMs,
      endedAtMs,
      ...(turn.isQuietRoomSingleTalk !== undefined
        ? { isQuietRoomSingleTalk: turn.isQuietRoomSingleTalk }
        : {}),
      ...(turn.adaptationWindowMs !== undefined
        ? { adaptationWindowMs: turn.adaptationWindowMs }
        : {}),
      ...(turn.measureWindowMs !== undefined
        ? { measureWindowMs: turn.measureWindowMs }
        : {}),
    };
  }
  return { ingested, playout };
}

export function loadScriptedManifest(
  manifestPath: string
): IngestedTabletopSession {
  const resolvedManifestPath = path.resolve(manifestPath);
  if (
    !fs.existsSync(resolvedManifestPath) ||
    !fs.statSync(resolvedManifestPath).isFile()
  ) {
    throw new Error(`Scripted manifest not found: ${manifestPath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(resolvedManifestPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `Invalid scripted manifest JSON "${manifestPath}": ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  const validation = validateCorpusManifest(parsed);
  if (!validation.ok) {
    throw new Error(
      `Invalid tabletop manifest "${manifestPath}": ${validation.errors.join('; ')}`
    );
  }
  const manifest = validation.manifest;
  const rootDir = path.dirname(resolvedManifestPath);
  const warnings: string[] = [];
  const turns: IngestedTabletopTurn[] = [];
  const ttsPlayouts: StageETtsPlayoutEvent[] = [];
  let cursorMs = 0;
  for (const turn of manifest.turns) {
    const { ingested, playout } = synthesizeManifestTurn(
      rootDir,
      turn,
      cursorMs,
      manifest,
      warnings
    );
    turns.push(ingested);
    if (playout) ttsPlayouts.push(playout);
    cursorMs = ingested.endMs;
  }
  const metadata: IngestedSessionMetadata = {
    sourceKind: 'scripted_manifest',
    sourcePath: manifestPath,
    sessionId: manifest.name,
    recordedAt: fs.statSync(resolvedManifestPath).mtime.toISOString(),
    buildVersion: manifest.buildVersion ?? 'unspecified',
    stageLabel: manifest.stageLabel ?? 'scripted_manifest',
    aecBackend: manifest.aecBackend ?? 'none',
    sampleRateHz: SAMPLE_RATE_HZ,
    ...(manifest.defaultLiveModel
      ? { defaultLiveModel: manifest.defaultLiveModel }
      : {}),
  };
  return {
    metadata,
    turns,
    ttsPlayouts,
    bargeInDucks: [],
    echoShieldEvents: [],
    systemSamples: [],
    warnings,
  };
}

export function ingestTabletopSource(
  sourcePath: string,
  options: StageETurnsOptions = {}
): IngestedTabletopSession {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(sourcePath);
  } catch (err) {
    throw new Error(
      `Tabletop source not found "${sourcePath}": ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  if (stat.isDirectory()) {
    return loadStageESessionFolder(sourcePath, options);
  }
  if (stat.isFile()) {
    if (path.extname(sourcePath).toLowerCase() === '.json') {
      if (options.turnsPath !== undefined) {
        throw new Error(
          '--turns is only supported for Stage E session folders, not scripted manifests.'
        );
      }
      return loadScriptedManifest(sourcePath);
    }
    throw new Error(
      `Unsupported tabletop source file "${sourcePath}"; expected a Stage E session folder or a .json scripted manifest.`
    );
  }
  throw new Error(`Unsupported tabletop source path: ${sourcePath}`);
}
