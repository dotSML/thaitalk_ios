import type { SpeakerGender } from '../types/translator.ts';

const BASE64_CHUNK_SIZE = 0x8000;
const PCM16_CLIP_THRESHOLD = 0.98;
const PCM16_NEGATIVE_SCALE = 0x8000;
const PCM16_POSITIVE_SCALE = 0x7fff;
const PCM16_FLOAT_DIVISOR = 32768;

/**
 * Encodes a byte slice to standard base64, preferring Node's native `Buffer`
 * on the server and chunked `btoa` in browsers.
 */
export function encodeBytesToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return '';
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
      'base64'
    );
  }
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += BASE64_CHUNK_SIZE) {
    const sub = bytes.subarray(i, i + BASE64_CHUNK_SIZE);
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

const VALID_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Decodes a base64 string into bytes, preferring Node's native `Buffer` on the
 * server and returning an empty byte slice instead of throwing on corrupt input.
 */
export function decodeBase64ToBytes(base64: string): Uint8Array {
  const clean = typeof base64 === 'string' ? base64.trim() : '';
  if (!clean || clean.length % 4 !== 0 || !VALID_BASE64_RE.test(clean)) {
    return new Uint8Array(0);
  }
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(clean, 'base64'));
  }
  try {
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return new Uint8Array(0);
  }
}

export interface Pcm16EncodeMetricsResult {
  base64: string;
  peak: number;
  clippedSamples: number;
}

/**
 * Encodes Float32 PCM audio (-1..1) into 16-bit little-endian PCM base64
 * while computing frame peak magnitude and clipping count (`|s| >= 0.98`).
 */
export function float32ToInt16Base64WithMetrics(
  samples: Float32Array
): Pcm16EncodeMetricsResult {
  const buffer = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buffer);
  let peak = 0;
  let clippedSamples = 0;
  for (let i = 0; i < samples.length; i++) {
    const raw = samples[i] ?? 0;
    const finite = Number.isFinite(raw) ? raw : 0;
    const abs = finite < 0 ? -finite : finite;
    if (abs > peak) peak = abs;
    if (abs >= PCM16_CLIP_THRESHOLD) clippedSamples += 1;
    const clamped = finite > 1 ? 1 : finite < -1 ? -1 : finite;
    view.setInt16(
      i * 2,
      clamped < 0 ? clamped * PCM16_NEGATIVE_SCALE : clamped * PCM16_POSITIVE_SCALE,
      true
    );
  }
  return {
    base64: encodeBytesToBase64(new Uint8Array(buffer)),
    peak,
    clippedSamples,
  };
}

/**
 * Encodes Float32 PCM audio (-1..1) into 16-bit little-endian PCM base64
 * for Gemini Live API 16kHz audio streaming.
 */
export function float32ToInt16Base64(samples: Float32Array): string {
  return float32ToInt16Base64WithMetrics(samples).base64;
}

/**
 * Resolves the target upstream PCM sample rate without fake-upsampling narrowband
 * 8 kHz Bluetooth HFP streams: returns `8000` for effective rates `<= 8500 Hz`,
 * and `16000` for wideband streams.
 */
export function resolveTargetCaptureSampleRate(
  effectiveSampleRate: number
): 8000 | 16000 {
  if (
    Number.isFinite(effectiveSampleRate) &&
    effectiveSampleRate > 0 &&
    effectiveSampleRate <= 8500
  ) {
    return 8000;
  }
  return 16000;
}

/**
 * Decodes 16-bit little-endian PCM base64 (from Gemini Live API 24kHz output)
 * into a Float32Array suitable for Web Audio AudioBuffer playback.
 */
export function pcmBase64ToFloat32(base64: string): Float32Array {
  const bytes = decodeBase64ToBytes(base64);
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const floats = new Float32Array(sampleCount);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < sampleCount; i++) {
    floats[i] = view.getInt16(i * 2, true) / PCM16_FLOAT_DIVISOR;
  }
  return floats;
}

/**
 * Selects the Gemini prebuilt voice matching a speaker's configured gender.
 */
export function resolveVoiceNameForGender(
  gender?: SpeakerGender
): 'Puck' | 'Kore' | 'Zephyr' {
  if (gender === 'male') return 'Puck';
  if (gender === 'female') return 'Kore';
  return 'Zephyr';
}

function writeAscii(view: DataView, offset: number, str: string): void {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

function alignEvenPcmParts(parts: Uint8Array[]): {
  alignedParts: Uint8Array[];
  dataLength: number;
} {
  let dataLength = 0;
  const alignedParts: Uint8Array[] = [];
  for (const bytes of parts) {
    const evenLength = bytes.byteLength - (bytes.byteLength % 2);
    if (evenLength > 0) {
      alignedParts.push(
        evenLength === bytes.byteLength ? bytes : bytes.subarray(0, evenLength)
      );
      dataLength += evenLength;
    }
  }
  return { alignedParts, dataLength };
}

function writeRiffWaveHeader(
  view: DataView,
  sampleRate: number,
  dataLength: number
): void {
  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // Audio format 1 = PCM
  view.setUint16(22, 1, true); // Mono = 1 channel
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate (sampleRate * 1ch * 2 bytes)
  view.setUint16(32, 2, true); // Block align (1ch * 2 bytes)
  view.setUint16(34, 16, true); // Bits per sample
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataLength, true);
}

/**
 * Wraps raw 16-bit little-endian mono PCM byte slices into a single RIFF/WAVE base64 string
 * in one allocation + one base64 encode pass.
 */
function pcmBytePartsToWavBase64(
  parts: Uint8Array[],
  sampleRate = 16000
): string | undefined {
  const safeRate =
    Number.isFinite(sampleRate) && sampleRate > 0 ? Math.round(sampleRate) : 16000;
  const { alignedParts, dataLength } = alignEvenPcmParts(parts);

  if (dataLength === 0) return undefined;

  const wavBuffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(wavBuffer);
  writeRiffWaveHeader(view, safeRate, dataLength);

  const wavBytes = new Uint8Array(wavBuffer);
  let offset = 44;
  for (const part of alignedParts) {
    wavBytes.set(part, offset);
    offset += part.byteLength;
  }

  return encodeBytesToBase64(wavBytes);
}

/**
 * Wraps raw 16-bit little-endian mono PCM base64 chunks into a raw RIFF/WAVE base64 string
 * suitable for `/api/voice-turn` fallback transcription or `data:audio/wav;base64,...` playback.
 */
export function pcmChunksToWavBase64(
  base64Chunks: string[],
  sampleRate = 16000
): string | undefined {
  if (!base64Chunks.length) return undefined;

  const decodedParts: Uint8Array[] = [];
  for (const chunk of base64Chunks) {
    if (!chunk) continue;
    const bytes = decodeBase64ToBytes(chunk);
    if (bytes.byteLength >= 2) {
      decodedParts.push(bytes);
    }
  }

  return pcmBytePartsToWavBase64(decodedParts, sampleRate);
}

/**
 * Wraps raw 16-bit little-endian mono PCM base64 chunks (e.g. 24kHz Gemini Live audio)
 * into a playable RIFF/WAVE data URL so spoken live turns can be replayed with zero network delay.
 */
export function pcm24kChunksToWavDataUrl(
  base64Chunks: string[],
  sampleRate = 24000
): string | undefined {
  const wavBase64 = pcmChunksToWavBase64(base64Chunks, sampleRate);
  return wavBase64 ? `data:audio/wav;base64,${wavBase64}` : undefined;
}

function readAscii(bytes: Uint8Array, start: number, end: number): string {
  let out = '';
  for (let i = start; i < end && i < bytes.length; i++) {
    out += String.fromCharCode(bytes[i] ?? 0);
  }
  return out;
}

function parseWavFmtChunk(
  view: DataView,
  dataStart: number
): { sampleRate: number; isMonoPcm16: boolean } {
  const audioFormat = view.getUint16(dataStart, true);
  const numChannels = view.getUint16(dataStart + 2, true);
  const sampleRate = view.getUint32(dataStart + 4, true);
  const bitsPerSample = view.getUint16(dataStart + 14, true);
  return {
    sampleRate,
    isMonoPcm16:
      audioFormat === 1 && numChannels === 1 && bitsPerSample === 16,
  };
}

function sliceWavDataChunk(
  bytes: Uint8Array,
  dataStart: number,
  chunkSize: number
): Uint8Array {
  const dataEnd = Math.min(bytes.byteLength, dataStart + chunkSize);
  const slice = bytes.subarray(dataStart, dataEnd);
  const evenLen = slice.byteLength - (slice.byteLength % 2);
  return evenLen === slice.byteLength ? slice : slice.subarray(0, evenLen);
}

function extractWavPcmAndSampleRate(bytes: Uint8Array): {
  isWav: boolean;
  isMonoPcm16: boolean;
  sampleRate?: number;
  pcm: Uint8Array;
} {
  if (
    bytes.byteLength >= 12 &&
    readAscii(bytes, 0, 4) === 'RIFF' &&
    readAscii(bytes, 8, 12) === 'WAVE'
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let sampleRate: number | undefined;
    let isMonoPcm16 = true;
    let dataSlice: Uint8Array | null = null;
    let offset = 12;

    while (offset + 8 <= bytes.byteLength) {
      const chunkId = readAscii(bytes, offset, offset + 4);
      const chunkSize = view.getUint32(offset + 4, true);
      const dataStart = offset + 8;

      if (chunkId === 'fmt ' && dataStart + 16 <= bytes.byteLength) {
        const parsedFmt = parseWavFmtChunk(view, dataStart);
        sampleRate = parsedFmt.sampleRate;
        isMonoPcm16 = parsedFmt.isMonoPcm16;
      } else if (chunkId === 'data' && dataSlice === null) {
        dataSlice = sliceWavDataChunk(bytes, dataStart, chunkSize);
      }

      const paddedSize = chunkSize + (chunkSize % 2);
      const nextOffset = dataStart + paddedSize;
      if (nextOffset <= offset || nextOffset > bytes.byteLength) {
        break;
      }
      offset = nextOffset;
    }

    return {
      isWav: true,
      isMonoPcm16,
      sampleRate,
      pcm: isMonoPcm16 && dataSlice ? dataSlice : new Uint8Array(0),
    };
  }

  const evenLen = bytes.byteLength - (bytes.byteLength % 2);
  return {
    isWav: false,
    isMonoPcm16: true,
    pcm: evenLen === bytes.byteLength ? bytes : bytes.subarray(0, evenLen),
  };
}

/**
 * Assembles one or more Gemini TTS inlineData base64 parts (complete WAV clips or
 * headerless 16-bit PCM chunks) into a single valid RIFF/WAVE base64 string so no
 * trailing audio parts are ever dropped on long translations.
 */
export function assembleWavFromAudioParts(
  base64Parts: string[],
  defaultSampleRate = 24000
): string | undefined {
  const nonEmpty = base64Parts
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter(Boolean);
  if (nonEmpty.length === 0) return undefined;

  const firstPart = nonEmpty[0];
  if (nonEmpty.length === 1 && firstPart !== undefined) {
    const bytes = decodeBase64ToBytes(firstPart);
    if (bytes.byteLength === 0) return undefined;
    const extracted = extractWavPcmAndSampleRate(bytes);
    if (extracted.isWav) {
      return firstPart;
    }
    return pcmBytePartsToWavBase64([extracted.pcm], defaultSampleRate);
  }

  let sampleRate = defaultSampleRate;
  let foundSampleRate = false;
  const pcmParts: Uint8Array[] = [];

  for (const part of nonEmpty) {
    const bytes = decodeBase64ToBytes(part);
    if (bytes.byteLength === 0) continue;
    const extracted = extractWavPcmAndSampleRate(bytes);
    if (!foundSampleRate && extracted.sampleRate && extracted.sampleRate > 0) {
      sampleRate = extracted.sampleRate;
      foundSampleRate = true;
    }
    if (extracted.pcm.byteLength > 0) {
      pcmParts.push(extracted.pcm);
    }
  }

  return pcmBytePartsToWavBase64(pcmParts, sampleRate);
}

/**
 * Extracts raw 16-bit mono PCM base64 chunks from a WAV (or raw PCM) base64 payload,
 * enabling fallback TTS clips to stream smoothly over `/ws/live-translate` 24kHz PCM audio frames.
 */
const DEFAULT_PCM_CHUNK_BYTES = 9600;

export function extractPcmChunksFromWavBase64(
  wavBase64: string,
  chunkBytes = DEFAULT_PCM_CHUNK_BYTES
): string[] {
  const clean = typeof wavBase64 === 'string' ? wavBase64.trim() : '';
  if (!clean) return [];
  const bytes = decodeBase64ToBytes(clean);
  const { pcm } = extractWavPcmAndSampleRate(bytes);
  if (pcm.byteLength < 2) return [];

  const safeChunkBytes =
    Number.isFinite(chunkBytes) && chunkBytes >= 2
      ? Math.floor(chunkBytes)
      : DEFAULT_PCM_CHUNK_BYTES;
  const evenChunkBytes = Math.max(2, safeChunkBytes - (safeChunkBytes % 2));
  const chunks: string[] = [];
  for (let offset = 0; offset < pcm.byteLength; offset += evenChunkBytes) {
    const slice = pcm.subarray(offset, Math.min(pcm.byteLength, offset + evenChunkBytes));
    const evenLen = slice.byteLength - (slice.byteLength % 2);
    if (evenLen < 2) continue;
    const part = evenLen === slice.byteLength ? slice : slice.subarray(0, evenLen);
    chunks.push(encodeBytesToBase64(part));
  }
  return chunks;
}

/**
 * Generates a silent 16-bit mono PCM base64 frame of the requested duration
 * for trailing ASR end-of-word padding before sending manual `activityEnd`.
 */
const MIN_SILENCE_DURATION_MS = 20;
const MAX_SILENCE_DURATION_MS = 1000;
const MIN_SILENCE_SAMPLE_COUNT = 160;
const DEFAULT_SILENCE_SAMPLE_RATE = 16000;

export function createSilencePcm16Base64(
  durationMs: number,
  sampleRate = DEFAULT_SILENCE_SAMPLE_RATE
): string {
  const safeDuration = Math.max(
    MIN_SILENCE_DURATION_MS,
    Math.min(MAX_SILENCE_DURATION_MS, Math.round(durationMs))
  );
  const sampleCount = Math.max(
    MIN_SILENCE_SAMPLE_COUNT,
    Math.round((safeDuration / 1000) * sampleRate)
  );
  return float32ToInt16Base64(new Float32Array(sampleCount));
}

/**
 * Estimates total audio duration in milliseconds across base64-encoded 16-bit mono PCM chunks.
 */
export function estimatePcm16ChunksDurationMs(
  base64Chunks: string[],
  sampleRate = 16000
): number {
  if (!base64Chunks.length || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return 0;
  }
  let totalBytes = 0;
  for (const chunk of base64Chunks) {
    if (!chunk) continue;
    const len = chunk.length;
    const padding = chunk.endsWith('==') ? 2 : chunk.endsWith('=') ? 1 : 0;
    const decodedBytes = Math.max(0, Math.floor((len * 3) / 4) - padding);
    totalBytes += decodedBytes - (decodedBytes % 2);
  }
  const sampleCount = totalBytes / 2;
  return Math.round((sampleCount / sampleRate) * 1000);
}

/**
 * Resamples mono Float32 PCM audio from any browser hardware sample rate (e.g. 48kHz / 44.1kHz on iOS/iPadOS)
 * into clean 16kHz PCM for Gemini Live API. Uses anti-aliased triangular filtering when downsampling.
 */
export function resampleFloat32(
  samples: Float32Array,
  sourceSampleRate: number,
  targetSampleRate: number
): Float32Array {
  if (
    !samples.length ||
    !Number.isFinite(sourceSampleRate) ||
    !Number.isFinite(targetSampleRate) ||
    sourceSampleRate <= 0 ||
    targetSampleRate <= 0 ||
    Math.round(sourceSampleRate) === Math.round(targetSampleRate)
  ) {
    return samples;
  }

  const ratio = sourceSampleRate / targetSampleRate;
  const outputLength = Math.max(1, Math.round(samples.length / ratio));
  const output = new Float32Array(outputLength);

  if (ratio > 1) {
    // Downsampling: anti-aliased triangular (Bartlett) kernel across [-ratio, +ratio]
    // suppresses high-frequency folding distortion much more cleanly than box averaging
    const radius = ratio;
    for (let i = 0; i < outputLength; i++) {
      const center = (i + 0.5) * ratio - 0.5;
      const start = Math.max(0, Math.floor(center - radius));
      const end = Math.min(samples.length - 1, Math.ceil(center + radius));
      let weightedSum = 0;
      let weightTotal = 0;
      for (let j = start; j <= end; j++) {
        const w = Math.max(0, 1 - Math.abs(j - center) / radius);
        weightedSum += (samples[j] ?? 0) * w;
        weightTotal += w;
      }
      output[i] =
        weightTotal > 0
          ? weightedSum / weightTotal
          : (samples[Math.min(samples.length - 1, Math.round(center))] ?? 0);
    }
  } else {
    // Upsampling: linear interpolation
    for (let i = 0; i < outputLength; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = samples[Math.min(idx, samples.length - 1)] ?? 0;
      const s1 = samples[Math.min(idx + 1, samples.length - 1)] ?? 0;
      output[i] = s0 + (s1 - s0) * frac;
    }
  }

  return output;
}

const RESAMPLER_LOBE_RADIUS = 3;

/**
 * Stateful streaming mono Float32 PCM resampler that preserves continuous sample
 * phase and Hann-windowed sinc lookbehind/lookahead overlap across chunks so
 * chunked microphone capture (48 kHz, 44.1 kHz, etc.) produces click-free,
 * drift-free 16 kHz PCM bit-identical to contiguous resampling.
 */
export class StreamingFloat32Resampler {
  private sourceSampleRate = 16000;
  private targetSampleRate = 16000;
  private ratio = 1;
  private passThrough = true;
  private halfWidth = 1;
  private buffer: Float32Array = new Float32Array(0);
  private nextCenter = 0;

  constructor(sourceSampleRate: number, targetSampleRate = 16000) {
    this.reset(sourceSampleRate, targetSampleRate);
  }

  reset(sourceSampleRate?: number, targetSampleRate?: number): void {
    const src = sourceSampleRate ?? this.sourceSampleRate;
    const dst = targetSampleRate ?? this.targetSampleRate;
    this.sourceSampleRate = src;
    this.targetSampleRate = dst;
    this.buffer = new Float32Array(0);

    if (
      !Number.isFinite(src) ||
      !Number.isFinite(dst) ||
      src <= 0 ||
      dst <= 0 ||
      Math.round(src) === Math.round(dst) ||
      (Math.round(dst) === 8000 && src <= 8000)
    ) {
      this.ratio = 1;
      this.passThrough = true;
      this.halfWidth = 1;
      this.nextCenter = 0;
      return;
    }

    this.ratio = src / dst;
    this.passThrough = false;
    this.halfWidth =
      this.ratio > 1 ? Math.ceil(this.ratio * RESAMPLER_LOBE_RADIUS) : 1;
    this.nextCenter = this.ratio > 1 ? 0.5 * this.ratio - 0.5 : 0;
  }

  private sampleDown(data: Float32Array, center: number): number {
    const start = Math.floor(center - this.halfWidth);
    const end = Math.ceil(center + this.halfWidth);
    const maxIdx = data.length - 1;
    let weightedSum = 0;
    let weightTotal = 0;

    for (let j = start; j <= end; j++) {
      const x = (j - center) / this.ratio;
      const absX = Math.abs(x);
      if (absX >= RESAMPLER_LOBE_RADIUS) continue;
      let w: number;
      if (absX < 1e-7) {
        w = 1;
      } else {
        const piX = Math.PI * x;
        const sincVal = Math.sin(piX) / piX;
        const hannVal = 0.5 * (1 + Math.cos(piX / RESAMPLER_LOBE_RADIUS));
        w = sincVal * hannVal;
      }
      const idx = j < 0 ? 0 : j > maxIdx ? maxIdx : j;
      weightedSum += (data[idx] ?? 0) * w;
      weightTotal += w;
    }

    const sample =
      weightTotal > 1e-6
        ? weightedSum / weightTotal
        : (data[Math.min(maxIdx, Math.max(0, Math.round(center)))] ?? 0);
    return Math.max(-1, Math.min(1, sample));
  }

  process(samples: Float32Array): Float32Array {
    if (!samples.length) return new Float32Array(0);
    if (this.passThrough) return samples;

    let combined: Float32Array;
    if (this.buffer.length === 0) {
      combined = samples;
    } else {
      combined = new Float32Array(this.buffer.length + samples.length);
      combined.set(this.buffer, 0);
      combined.set(samples, this.buffer.length);
    }

    if (this.ratio > 1) {
      return this.processDownsampling(samples, combined);
    }
    return this.processUpsampling(samples, combined);
  }

  private processDownsampling(
    samples: Float32Array,
    combined: Float32Array
  ): Float32Array {
    const limit = combined.length - this.halfWidth;
    if (this.nextCenter >= limit) {
      this.buffer = combined === samples ? samples.slice() : combined;
      return new Float32Array(0);
    }

    const estimatedCount = Math.floor((limit - this.nextCenter) / this.ratio) + 1;
    const out = new Float32Array(Math.max(0, estimatedCount));
    let count = 0;
    let center = this.nextCenter;
    while (center + this.halfWidth < combined.length) {
      out[count++] = this.sampleDown(combined, center);
      center += this.ratio;
    }

    this.nextCenter = center;
    const dropCount = Math.max(0, Math.floor(this.nextCenter - this.halfWidth));
    this.buffer = combined.slice(dropCount);
    this.nextCenter -= dropCount;
    return count === out.length ? out : out.subarray(0, count);
  }

  private processUpsampling(
    samples: Float32Array,
    combined: Float32Array
  ): Float32Array {
    // Upsampling: continuous linear interpolation across chunk boundaries
    const limit = combined.length - 1;
    if (this.nextCenter >= limit) {
      this.buffer = combined === samples ? samples.slice() : combined;
      return new Float32Array(0);
    }

    const estimatedCount = Math.floor((limit - this.nextCenter) / this.ratio) + 1;
    const out = new Float32Array(Math.max(0, estimatedCount));
    let count = 0;
    let center = this.nextCenter;
    while (center + 1 < combined.length) {
      const idx = Math.floor(center);
      const frac = center - idx;
      const s0 = combined[idx] ?? 0;
      const s1 = combined[idx + 1] ?? 0;
      out[count++] = s0 + (s1 - s0) * frac;
      center += this.ratio;
    }

    this.nextCenter = center;
    const dropCount = Math.max(0, Math.floor(this.nextCenter) - 1);
    this.buffer = combined.slice(dropCount);
    this.nextCenter -= dropCount;
    return count === out.length ? out : out.subarray(0, count);
  }

  flush(): Float32Array {
    if (this.passThrough || this.buffer.length === 0) {
      this.reset();
      return new Float32Array(0);
    }

    const data = this.buffer;
    const values: number[] = [];
    let center = this.nextCenter;

    if (this.ratio > 1) {
      while (center < data.length) {
        values.push(this.sampleDown(data, center));
        center += this.ratio;
      }
    } else {
      const maxIdx = data.length - 1;
      while (center < data.length) {
        const idx = Math.min(maxIdx, Math.max(0, Math.floor(center)));
        const nextIdx = Math.min(maxIdx, idx + 1);
        const frac = Math.max(0, center - idx);
        const d0 = data[idx] ?? 0;
        const d1 = data[nextIdx] ?? 0;
        values.push(d0 + (d1 - d0) * frac);
        center += this.ratio;
      }
    }

    this.reset();
    return Float32Array.from(values);
  }

  getSourceSampleRate(): number {
    return this.sourceSampleRate;
  }

  getTargetSampleRate(): number {
    return this.targetSampleRate;
  }
}

interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

class BiquadSection {
  private b0 = 1;
  private b1 = 0;
  private b2 = 0;
  private a1 = 0;
  private a2 = 0;
  private z1 = 0;
  private z2 = 0;

  configure(coeffs: BiquadCoeffs): void {
    this.b0 = coeffs.b0;
    this.b1 = coeffs.b1;
    this.b2 = coeffs.b2;
    this.a1 = coeffs.a1;
    this.a2 = coeffs.a2;
  }

  reset(): void {
    this.z1 = 0;
    this.z2 = 0;
  }

  processSample(x: number): number {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}

function designButterworthBiquad(
  type: 'lowpass' | 'highpass',
  cutoffHz: number,
  sampleRate: number,
  q = Math.SQRT1_2
): BiquadCoeffs {
  const safeNyquist = Math.max(100, sampleRate * 0.48);
  const clampedFreq = Math.max(20, Math.min(safeNyquist, cutoffHz));
  const w0 = (2 * Math.PI * clampedFreq) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / (2 * q);
  const a0 = 1 + alpha;

  if (type === 'lowpass') {
    const b1 = 1 - cosW0;
    const b0 = b1 * 0.5;
    return {
      b0: b0 / a0,
      b1: b1 / a0,
      b2: b0 / a0,
      a1: (-2 * cosW0) / a0,
      a2: (1 - alpha) / a0,
    };
  }

  const b1 = -(1 + cosW0);
  const b0 = (1 + cosW0) * 0.5;
  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b0 / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
  };
}

export interface SpeechBandEnergyAnalysis {
  rms: number;
  coreBandEnergy: number;
  highBandEnergy: number;
  highToCoreRatio: number;
}

/**
 * Compares speech energy in the wideband upper band (>~3.6 kHz, capped at 7.5 kHz)
 * against the telephone core speech band (0.3–3.4 kHz) using lightweight 2nd-order
 * Butterworth biquad stages.
 */
const SPEECH_BAND_CORE_HIGHPASS_HZ = 300;
const SPEECH_BAND_CORE_LOWPASS_HZ = 3400;
const SPEECH_BAND_HIGH_HIGHPASS_HZ = 3600;
const SPEECH_BAND_HIGH_LOWPASS_HZ = 7500;
const SPEECH_BAND_HIGH_LP_MIN_SAMPLE_RATE = 18000;

interface SpeechBandFilterSections {
  coreHp: BiquadSection;
  coreLp: BiquadSection;
  highHp1: BiquadSection;
  highHp2: BiquadSection;
  highLp: BiquadSection | null;
}

function configureSpeechBandFilters(
  filters: SpeechBandFilterSections,
  sampleRate: number
): boolean {
  filters.coreHp.configure(
    designButterworthBiquad('highpass', SPEECH_BAND_CORE_HIGHPASS_HZ, sampleRate)
  );
  filters.coreLp.configure(
    designButterworthBiquad('lowpass', SPEECH_BAND_CORE_LOWPASS_HZ, sampleRate)
  );
  filters.highHp1.configure(
    designButterworthBiquad('highpass', SPEECH_BAND_HIGH_HIGHPASS_HZ, sampleRate)
  );
  filters.highHp2.configure(
    designButterworthBiquad('highpass', SPEECH_BAND_HIGH_HIGHPASS_HZ, sampleRate)
  );
  const useHighLp = sampleRate >= SPEECH_BAND_HIGH_LP_MIN_SAMPLE_RATE;
  if (useHighLp) {
    filters.highLp?.configure(
      designButterworthBiquad('lowpass', SPEECH_BAND_HIGH_LOWPASS_HZ, sampleRate)
    );
  }
  return useHighLp;
}

export function analyzeSpeechBandEnergy(
  samples: Float32Array,
  sampleRate: number
): SpeechBandEnergyAnalysis {
  if (!samples.length || !Number.isFinite(sampleRate) || sampleRate < 16000) {
    return { rms: 0, coreBandEnergy: 0, highBandEnergy: 0, highToCoreRatio: 0 };
  }

  const coreHp = new BiquadSection();
  const coreLp = new BiquadSection();
  const highHp1 = new BiquadSection();
  const highHp2 = new BiquadSection();
  const useHighLp = sampleRate >= SPEECH_BAND_HIGH_LP_MIN_SAMPLE_RATE;
  const highLp = useHighLp ? new BiquadSection() : null;
  configureSpeechBandFilters(
    { coreHp, coreLp, highHp1, highHp2, highLp },
    sampleRate
  );

  let sumSq = 0;
  let coreEnergy = 0;
  let highEnergy = 0;
  for (let i = 0; i < samples.length; i++) {
    const raw = samples[i] ?? 0;
    const x = Number.isFinite(raw) ? raw : 0;
    sumSq += x * x;

    const core = coreLp.processSample(coreHp.processSample(x));
    let high = highHp2.processSample(highHp1.processSample(x));
    if (highLp) {
      high = highLp.processSample(high);
    }

    coreEnergy += core * core;
    highEnergy += high * high;
  }

  const rms = Math.sqrt(sumSq / samples.length);
  const highToCoreRatio =
    coreEnergy > 1e-12 ? highEnergy / coreEnergy : 0;

  return {
    rms,
    coreBandEnergy: coreEnergy / samples.length,
    highBandEnergy: highEnergy / samples.length,
    highToCoreRatio,
  };
}

export const NARROWBAND_MIN_ACTIVE_FRAMES = 75;
export const NARROWBAND_MIN_SPEECH_RMS = 0.008;
export const NARROWBAND_HIGH_TO_CORE_RATIO_THRESHOLD = 0.0008;

export interface NarrowbandRollOffOptions {
  minActiveFrames?: number;
  minSpeechRms?: number;
  narrowbandRatioThreshold?: number;
  windowFrames?: number;
}

export interface NarrowbandRollOffResult {
  activeFrames: number;
  ready: boolean;
  highToCoreRatio: number;
  narrowbandDetected: boolean;
}

/**
 * Stateful detector for OS-upsampled 8 kHz Bluetooth HFP microphones reporting 48 kHz
 * (or 16+ kHz) to Web Audio. Accumulates speech-band (>3.6 kHz vs 0.3–3.4 kHz) energy
 * across active speech frames (`sampleRate >= 16000`, `rms >= 0.008`, `>= 75` frames)
 * with continuous biquad filter state across chunk boundaries.
 */
export class NarrowbandRollOffDetector {
  private readonly minActiveFrames: number;
  private readonly minSpeechRms: number;
  private readonly narrowbandRatioThreshold: number;
  private readonly maxWindowFrames: number;

  private configuredSampleRate = 0;
  private readonly coreHp = new BiquadSection();
  private readonly coreLp = new BiquadSection();
  private readonly highHp1 = new BiquadSection();
  private readonly highHp2 = new BiquadSection();
  private readonly highLp = new BiquadSection();
  private useHighLp = false;

  private readonly window: Array<{ core: number; high: number }> = [];
  private coreSum = 0;
  private highSum = 0;
  private activeFrames = 0;

  constructor(options?: NarrowbandRollOffOptions) {
    this.minActiveFrames = Math.max(
      1,
      Math.round(options?.minActiveFrames ?? NARROWBAND_MIN_ACTIVE_FRAMES)
    );
    this.minSpeechRms = Math.max(
      0,
      options?.minSpeechRms ?? NARROWBAND_MIN_SPEECH_RMS
    );
    this.narrowbandRatioThreshold = Math.max(
      0,
      options?.narrowbandRatioThreshold ??
        NARROWBAND_HIGH_TO_CORE_RATIO_THRESHOLD
    );
    this.maxWindowFrames = Math.max(
      this.minActiveFrames,
      Math.round(options?.windowFrames ?? 100)
    );
  }

  reset(): void {
    this.configuredSampleRate = 0;
    this.coreHp.reset();
    this.coreLp.reset();
    this.highHp1.reset();
    this.highHp2.reset();
    this.highLp.reset();
    this.window.length = 0;
    this.coreSum = 0;
    this.highSum = 0;
    this.activeFrames = 0;
  }

  private ensureFiltersConfigured(sampleRate: number): void {
    const rounded = Math.round(sampleRate);
    if (this.configuredSampleRate === rounded) return;
    this.configuredSampleRate = rounded;
    this.coreHp.reset();
    this.coreLp.reset();
    this.highHp1.reset();
    this.highHp2.reset();
    this.highLp.reset();

    this.useHighLp = configureSpeechBandFilters(
      {
        coreHp: this.coreHp,
        coreLp: this.coreLp,
        highHp1: this.highHp1,
        highHp2: this.highHp2,
        highLp: this.highLp,
      },
      sampleRate
    );
  }

  pushFrame(
    samples: Float32Array,
    sampleRate: number,
    precomputedRms?: number
  ): NarrowbandRollOffResult {
    if (!samples.length || !Number.isFinite(sampleRate) || sampleRate < 16000) {
      return this.getState();
    }

    this.ensureFiltersConfigured(sampleRate);

    let sumSq = 0;
    let coreEnergy = 0;
    let highEnergy = 0;
    const hasPrecomputedRms =
      typeof precomputedRms === 'number' && Number.isFinite(precomputedRms);
    const needRms = !hasPrecomputedRms;

    for (let i = 0; i < samples.length; i++) {
      const raw = samples[i] ?? 0;
      const x = Number.isFinite(raw) ? raw : 0;
      if (needRms) {
        sumSq += x * x;
      }
      const core = this.coreLp.processSample(this.coreHp.processSample(x));
      let high = this.highHp2.processSample(this.highHp1.processSample(x));
      if (this.useHighLp) {
        high = this.highLp.processSample(high);
      }
      coreEnergy += core * core;
      highEnergy += high * high;
    }

    const rms = hasPrecomputedRms
      ? precomputedRms
      : Math.sqrt(sumSq / samples.length);
    if (rms < this.minSpeechRms) {
      return this.getState();
    }

    const meanCore = coreEnergy / samples.length;
    const meanHigh = highEnergy / samples.length;
    this.activeFrames += 1;
    this.window.push({ core: meanCore, high: meanHigh });
    this.coreSum += meanCore;
    this.highSum += meanHigh;

    while (this.window.length > this.maxWindowFrames) {
      const dropped = this.window.shift();
      if (dropped) {
        this.coreSum = Math.max(0, this.coreSum - dropped.core);
        this.highSum = Math.max(0, this.highSum - dropped.high);
      }
    }

    return this.getState();
  }

  getState(): NarrowbandRollOffResult {
    const ready = this.activeFrames >= this.minActiveFrames;
    const highToCoreRatio =
      this.coreSum > 1e-12 ? this.highSum / this.coreSum : 0;
    return {
      activeFrames: this.activeFrames,
      ready,
      highToCoreRatio,
      narrowbandDetected:
        ready &&
        this.coreSum > 1e-12 &&
        highToCoreRatio < this.narrowbandRatioThreshold,
    };
  }
}
