import type {
  Kpa2FrameTelemetry,
  KpaDecodedFrame,
  TabletopWireProtocol,
} from './types.ts';

/**
 * Khuu PCM Audio (KPA) binary framing for tabletop audio evaluation fixtures.
 *
 * KPA1 matches the production `parseLiveBinaryAudioFrame` 20-byte header in
 * `backend/server/httpSecurity.ts` byte-for-byte.
 *
 * KPA2 keeps the same 20-byte size and keeps sampleRate/sequence/payloadBytes
 * at offsets 8..19, while reusing bytes 5..7 for telemetry:
 *   0..3   magic "KPA2"
 *   4      version (2)
 *   5      frame type nibble (high nibble, 1 = PCM16LE) | telemetry flags (bits 0..2)
 *   6      Silero speech probability U8 (0..255 -> 0.0..1.0)
 *   7      leveler gain Int8 in 0.25 dB increments (-128..127 -> -32..+31.75 dB)
 *   8..11  sample rate in Hz (8000 or 16000)
 *   12..15 sequence number
 *   16..19 payload byte length
 *   20..   raw PCM16LE payload
 */
export const KPA1_MAGIC = 'KPA1';
export const KPA2_MAGIC = 'KPA2';
export const KPA_HEADER_BYTES = 20;
export const KPA_FRAME_TYPE_PCM16LE = 1;
export const KPA_FRAME_SAMPLES_16K = 320;
export const KPA_FRAME_BYTES_16K = 640;
export const KPA2_FLAG_PLAYBACK_ACTIVE = 1 << 0;
export const KPA2_FLAG_VPIO_CONVERGED = 1 << 1;
export const KPA2_FLAG_IMPULSE_CLAMPED = 1 << 2;

/** Matches `MAX_LIVE_WS_BINARY_AUDIO_BYTES` in `httpSecurity.ts`. */
export const MAX_KPA_PAYLOAD_BYTES = 256 * 1024;

const KPA2_TYPE_SHIFT = 4;
const KPA2_TELEMETRY_FLAG_MASK =
  KPA2_FLAG_PLAYBACK_ACTIVE |
  KPA2_FLAG_VPIO_CONVERGED |
  KPA2_FLAG_IMPULSE_CLAMPED;

const MIN_LEVELER_GAIN_DB = -32;
const MAX_LEVELER_GAIN_DB = 31.75;

function isSupportedSampleRate(
  sampleRate: number
): sampleRate is 8000 | 16000 {
  return sampleRate === 8000 || sampleRate === 16000;
}

function assertValidSampleRate(sampleRate: number): void {
  if (!isSupportedSampleRate(sampleRate)) {
    throw new RangeError(
      `Unsupported KPA sample rate ${String(sampleRate)}; expected 8000 or 16000.`
    );
  }
}

function assertValidSequence(sequence: number): void {
  if (
    typeof sequence !== 'number' ||
    !Number.isInteger(sequence) ||
    sequence < 0 ||
    sequence > 0xffffffff
  ) {
    throw new RangeError(
      `Invalid KPA sequence ${String(sequence)}; expected uint32.`
    );
  }
}

function assertValidPcmPayload(pcm: Buffer): void {
  if (!Buffer.isBuffer(pcm)) {
    throw new TypeError('KPA pcm payload must be a Buffer.');
  }
  if (pcm.length <= 0) {
    throw new RangeError('KPA pcm payload must not be empty.');
  }
  if (pcm.length % 2 !== 0) {
    throw new RangeError('KPA pcm payload must have an even byte length.');
  }
  if (pcm.length > MAX_KPA_PAYLOAD_BYTES) {
    throw new RangeError(
      `KPA pcm payload ${pcm.length} bytes exceeds ${MAX_KPA_PAYLOAD_BYTES} bytes.`
    );
  }
}

function clampFinite(value: number, min: number, max: number): number {
  if (typeof value !== 'number' || Number.isNaN(value)) {
    return Math.min(Math.max(0, min), max);
  }
  if (value === Infinity) return max;
  if (value === -Infinity) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function decodePayload(
  buffer: Buffer
):
  | { ok: true; sampleRate: 8000 | 16000; sequence: number; payloadBytes: number; pcm: Buffer }
  | { ok: false; reason: string } {
  const sampleRate = buffer.readUInt32LE(8);
  if (!isSupportedSampleRate(sampleRate)) {
    return { ok: false, reason: 'unsupported_sample_rate' };
  }
  const sequence = buffer.readUInt32LE(12);
  const payloadBytes = buffer.readUInt32LE(16);
  if (payloadBytes <= 0) return { ok: false, reason: 'invalid_payload_length' };
  if (payloadBytes > MAX_KPA_PAYLOAD_BYTES) {
    return { ok: false, reason: 'oversized_payload' };
  }
  if (payloadBytes % 2 !== 0) {
    return { ok: false, reason: 'odd_pcm16_length' };
  }
  const remainingBytes = buffer.length - KPA_HEADER_BYTES;
  if (payloadBytes !== remainingBytes) {
    return { ok: false, reason: 'payload_length_mismatch' };
  }
  return {
    ok: true,
    sampleRate,
    sequence,
    payloadBytes,
    pcm: Buffer.from(buffer.subarray(KPA_HEADER_BYTES, KPA_HEADER_BYTES + payloadBytes)),
  };
}

export function encodeKpa1Frame(params: {
  pcm: Buffer;
  sampleRate: 8000 | 16000;
  sequence: number;
}): Buffer {
  assertValidPcmPayload(params.pcm);
  assertValidSampleRate(params.sampleRate);
  assertValidSequence(params.sequence);
  const frame = Buffer.allocUnsafe(KPA_HEADER_BYTES + params.pcm.length);
  frame.write(KPA1_MAGIC, 0, 'ascii');
  frame[4] = 1;
  frame[5] = KPA_FRAME_TYPE_PCM16LE;
  frame.writeUInt16LE(0, 6);
  frame.writeUInt32LE(params.sampleRate, 8);
  frame.writeUInt32LE(params.sequence, 12);
  frame.writeUInt32LE(params.pcm.length, 16);
  params.pcm.copy(frame, KPA_HEADER_BYTES);
  return frame;
}

export function encodeKpa2Frame(params: {
  pcm: Buffer;
  sampleRate: 8000 | 16000;
  sequence: number;
  telemetry: Kpa2FrameTelemetry;
}): Buffer {
  assertValidPcmPayload(params.pcm);
  assertValidSampleRate(params.sampleRate);
  assertValidSequence(params.sequence);
  const telemetry = params.telemetry;
  const speechProbU8 = Math.round(
    clampFinite(telemetry.sileroSpeechProb, 0, 1) * 255
  );
  const gainQuarterDb = Math.round(
    clampFinite(
      telemetry.levelerGainDb,
      MIN_LEVELER_GAIN_DB,
      MAX_LEVELER_GAIN_DB
    ) * 4
  );
  let flags = 0;
  if (telemetry.isPlaybackActive) flags |= KPA2_FLAG_PLAYBACK_ACTIVE;
  if (telemetry.isVpioConverged) flags |= KPA2_FLAG_VPIO_CONVERGED;
  if (telemetry.isImpulseClamped) flags |= KPA2_FLAG_IMPULSE_CLAMPED;

  const frame = Buffer.allocUnsafe(KPA_HEADER_BYTES + params.pcm.length);
  frame.write(KPA2_MAGIC, 0, 'ascii');
  frame[4] = 2;
  frame[5] = (KPA_FRAME_TYPE_PCM16LE << KPA2_TYPE_SHIFT) | flags;
  frame[6] = speechProbU8;
  frame.writeInt8(gainQuarterDb, 7);
  frame.writeUInt32LE(params.sampleRate, 8);
  frame.writeUInt32LE(params.sequence, 12);
  frame.writeUInt32LE(params.pcm.length, 16);
  params.pcm.copy(frame, KPA_HEADER_BYTES);
  return frame;
}

export function decodeKpaFrame(
  buffer: Buffer
): { ok: true; frame: KpaDecodedFrame } | { ok: false; reason: string } {
  if (!Buffer.isBuffer(buffer)) {
    return { ok: false, reason: 'invalid_input' };
  }
  if (buffer.length <= 0) return { ok: false, reason: 'empty' };
  if (buffer.length < KPA_HEADER_BYTES) {
    return { ok: false, reason: 'truncated_header' };
  }
  const magic = buffer.toString('ascii', 0, 4);
  if (magic !== KPA1_MAGIC && magic !== KPA2_MAGIC) {
    return { ok: false, reason: 'invalid_magic' };
  }

  if (magic === KPA1_MAGIC) {
    if (buffer[4] !== 1) return { ok: false, reason: 'unsupported_version' };
    if (buffer[5] !== KPA_FRAME_TYPE_PCM16LE) {
      return { ok: false, reason: 'unsupported_type' };
    }
    if (buffer.readUInt16LE(6) !== 0) {
      return { ok: false, reason: 'unsupported_flags' };
    }
    const payload = decodePayload(buffer);
    if (!payload.ok) return payload;
    const protocol: TabletopWireProtocol = 'kpa1';
    return {
      ok: true,
      frame: {
        protocol,
        version: 1,
        sampleRate: payload.sampleRate,
        sequence: payload.sequence,
        payloadBytes: payload.payloadBytes,
        pcm: payload.pcm,
      },
    };
  }

  if (buffer[4] !== 2) return { ok: false, reason: 'unsupported_version' };
  const headerByte = buffer[5] ?? 0;
  const frameType = headerByte >> KPA2_TYPE_SHIFT;
  if (frameType !== KPA_FRAME_TYPE_PCM16LE) {
    return { ok: false, reason: 'unsupported_type' };
  }
  const flags = headerByte & 0x0f;
  if ((flags & ~KPA2_TELEMETRY_FLAG_MASK) !== 0) {
    return { ok: false, reason: 'unsupported_flags' };
  }
  const payload = decodePayload(buffer);
  if (!payload.ok) return payload;
  const speechProbU8 = buffer[6] ?? 0;
  const gainQuarterDb = buffer.readInt8(7);
  const protocol: TabletopWireProtocol = 'kpa2';
  return {
    ok: true,
    frame: {
      protocol,
      version: 2,
      sampleRate: payload.sampleRate,
      sequence: payload.sequence,
      payloadBytes: payload.payloadBytes,
      pcm: payload.pcm,
      telemetry: {
        sileroSpeechProb: speechProbU8 / 255,
        levelerGainDb: gainQuarterDb / 4,
        isPlaybackActive: (flags & KPA2_FLAG_PLAYBACK_ACTIVE) !== 0,
        isVpioConverged: (flags & KPA2_FLAG_VPIO_CONVERGED) !== 0,
        isImpulseClamped: (flags & KPA2_FLAG_IMPULSE_CLAMPED) !== 0,
      },
    },
  };
}

/**
 * Splits a 16 kHz mono PCM16LE buffer into exact 20 ms frames (320 samples /
 * 640 bytes). A non-empty trailing partial frame is zero-padded to 20 ms.
 */
export function slicePcm16IntoFrames(
  pcm16: Buffer,
  sampleRate: 8000 | 16000 = 16000
): Buffer[] {
  assertValidSampleRate(sampleRate);
  const bytesPerFrame =
    sampleRate === 8000 ? KPA_FRAME_BYTES_16K / 2 : KPA_FRAME_BYTES_16K;
  const evenLength = pcm16.length - (pcm16.length % 2);
  if (evenLength <= 0) return [];
  const frames: Buffer[] = [];
  for (let offset = 0; offset < evenLength; offset += bytesPerFrame) {
    const end = Math.min(offset + bytesPerFrame, evenLength);
    const chunk = pcm16.subarray(offset, end);
    if (chunk.length === bytesPerFrame) {
      frames.push(Buffer.from(chunk));
    } else {
      const padded = Buffer.alloc(bytesPerFrame);
      chunk.copy(padded, 0);
      frames.push(padded);
    }
  }
  return frames;
}
