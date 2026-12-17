export interface EvalWavInfo {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  dataOffset: number;
  dataLength: number;
  durationMs: number;
}

export interface ParsedEvalWav {
  info: EvalWavInfo;
  pcm: Buffer;
}

export const EVAL_WAV_SAMPLE_RATE = 16_000;
export const EVAL_WAV_CHANNELS = 1;
export const EVAL_WAV_BITS = 16;
export const EVAL_WAV_CHUNK_SAMPLES = 320; // 20 ms @ 16 kHz mono PCM16
export const EVAL_WAV_CHUNK_BYTES = EVAL_WAV_CHUNK_SAMPLES * 2;

/**
 * Minimal RIFF/WAVE parser for eval fixtures. Validates the container structure
 * without decoding samples and tolerates extra chunks (LIST, fact, JUNK, ...).
 */
export function parseEvalWav(buffer: Buffer): ParsedEvalWav {
  if (buffer.length < 44) {
    throw new Error('WAV file is too short to contain a valid RIFF header.');
  }
  if (buffer.toString('ascii', 0, 4) !== 'RIFF') {
    throw new Error('WAV file is missing the RIFF header.');
  }
  if (buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('WAV file is missing the WAVE identifier.');
  }

  let offset = 12;
  let audioFormat: number | null = null;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset: number | null = null;
  let dataLength = 0;

  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const chunkDataStart = offset + 8;
    const chunkEnd = chunkDataStart + chunkSize;
    if (chunkEnd > buffer.length) {
      throw new Error(
        `WAV chunk "${id}" exceeds file bounds (size=${chunkSize}).`
      );
    }
    if (id === 'fmt ') {
      if (chunkSize < 16) {
        throw new Error('WAV fmt chunk is too small.');
      }
      audioFormat = buffer.readUInt16LE(chunkDataStart);
      channels = buffer.readUInt16LE(chunkDataStart + 2);
      sampleRate = buffer.readUInt32LE(chunkDataStart + 4);
      bitsPerSample = buffer.readUInt16LE(chunkDataStart + 14);
    } else if (id === 'data') {
      dataOffset = chunkDataStart;
      dataLength = chunkSize;
    }
    offset = chunkEnd + (chunkSize % 2);
  }

  if (audioFormat === null) {
    throw new Error('WAV file is missing a "fmt " chunk.');
  }
  if (dataOffset === null) {
    throw new Error('WAV file is missing a "data" chunk.');
  }
  const bytesPerSecond =
    sampleRate * channels * Math.max(1, bitsPerSample / 8);
  const durationMs =
    bytesPerSecond > 0 ? (dataLength / bytesPerSecond) * 1000 : 0;
  return {
    info: {
      audioFormat,
      channels,
      sampleRate,
      bitsPerSample,
      dataOffset,
      dataLength,
      durationMs,
    },
    pcm: buffer.subarray(dataOffset, dataOffset + dataLength),
  };
}

export function validateEvalWavFormat(info: EvalWavInfo): string | null {
  if (info.audioFormat !== 1) {
    return `expected PCM format (1), got ${info.audioFormat}`;
  }
  if (info.channels !== EVAL_WAV_CHANNELS) {
    return `expected mono (${EVAL_WAV_CHANNELS} channel), got ${info.channels}`;
  }
  if (info.sampleRate !== EVAL_WAV_SAMPLE_RATE) {
    return `expected ${EVAL_WAV_SAMPLE_RATE} Hz, got ${info.sampleRate} Hz`;
  }
  if (info.bitsPerSample !== EVAL_WAV_BITS) {
    return `expected 16-bit PCM, got ${info.bitsPerSample}-bit`;
  }
  if (info.dataLength === 0 || info.dataLength % 2 !== 0) {
    return 'expected non-empty 16-bit PCM data length (even byte count)';
  }
  return null;
}

export function loadEvalWavBuffer(buffer: Buffer): ParsedEvalWav {
  const parsed = parseEvalWav(buffer);
  const formatError = validateEvalWavFormat(parsed.info);
  if (formatError) {
    throw new Error(
      `Unsupported eval audio: ${formatError}. Convert with: ffmpeg -i input -ac 1 -ar 16000 -sample_fmt s16 output.wav`
    );
  }
  return parsed;
}
