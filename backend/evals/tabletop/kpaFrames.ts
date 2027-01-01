import type { Kpa2FrameTelemetry, KpaDecodedFrame } from './types.ts';
import {
  encodeLiveBinaryAudioFrameV2,
  parseLiveBinaryAudioFrame,
} from '../../server/httpSecurity.ts';

/**
 * Khuu PCM Audio (KPA) binary framing for tabletop audio evaluation fixtures.
 *
 * KPA1/KPA2 encoding and decoding delegate to the production wire codec in
 * `backend/server/httpSecurity.ts` so there is a single 20-byte header parser:
 *   0..3   magic "KPA1" / "KPA2"
 *   4      version (1 / 2)
 *   KPA1: 5 frame type (1 = PCM16LE), 6..7 flags (must be 0)
 *   KPA2: 5 (1 << 4) | telemetry flags (bits 0..2), 6 Silero speech probability
 *         U8, 7 leveler gain Int8 in 0.25 dB increments
 *   Shared: 8..11 sample rate in Hz (8000 or 16000), 12..15 sequence number,
 *   16..19 payload byte length, 20.. raw PCM16LE payload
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
  return encodeLiveBinaryAudioFrameV2(params);
}

export function decodeKpaFrame(
  buffer: Buffer
): { ok: true; frame: KpaDecodedFrame } | { ok: false; reason: string } {
  if (!Buffer.isBuffer(buffer)) {
    return { ok: false, reason: 'invalid_input' };
  }
  const parsed = parseLiveBinaryAudioFrame(buffer);
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason };
  }
  return {
    ok: true,
    frame: {
      protocol: parsed.version === 2 ? 'kpa2' : 'kpa1',
      version: parsed.version,
      sampleRate: parsed.sampleRate === 8000 ? 8000 : 16000,
      sequence: parsed.sequence,
      payloadBytes: parsed.payloadBytes,
      pcm: parsed.pcm,
      ...(parsed.telemetry ? { telemetry: parsed.telemetry } : {}),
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
