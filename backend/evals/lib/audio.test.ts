import test from 'node:test';
import assert from 'node:assert/strict';
import {
  loadEvalWavBuffer,
  parseEvalWav,
  validateEvalWavFormat,
} from './audio.ts';
import { buildTestWav } from './testSupport.ts';

test('parseEvalWav parses a valid 16 kHz mono PCM16 WAV and reports duration', () => {
  const wav = buildTestWav({ samples: 320 });
  const parsed = parseEvalWav(wav);
  assert.equal(parsed.info.audioFormat, 1);
  assert.equal(parsed.info.channels, 1);
  assert.equal(parsed.info.sampleRate, 16_000);
  assert.equal(parsed.info.bitsPerSample, 16);
  assert.equal(parsed.info.dataLength, 640);
  assert.equal(Math.round(parsed.info.durationMs), 20);
  assert.equal(parsed.pcm.length, 640);
  assert.equal(validateEvalWavFormat(parsed.info), null);
  assert.equal(loadEvalWavBuffer(wav).pcm.length, 640);
});

test('parseEvalWav tolerates extra chunks before data', () => {
  const wav = buildTestWav({ samples: 160, extraChunk: true });
  const parsed = parseEvalWav(wav);
  assert.equal(parsed.info.dataLength, 320);
  assert.equal(validateEvalWavFormat(parsed.info), null);
});

test('parseEvalWav rejects malformed containers', () => {
  assert.throws(() => parseEvalWav(Buffer.alloc(10)), /too short/i);
  assert.throws(
    () => parseEvalWav(Buffer.concat([Buffer.from('XXXX'), Buffer.alloc(60)])),
    /RIFF/
  );
  const valid = buildTestWav();
  const badWave = Buffer.from(valid);
  badWave.write('XXXX', 8, 'ascii');
  assert.throws(() => parseEvalWav(badWave), /WAVE/);
  const truncated = valid.subarray(0, valid.length - 4);
  assert.throws(() => parseEvalWav(truncated), /exceeds file bounds/);
});

test('validateEvalWavFormat rejects wrong format, channels, sample rate, and bit depth', () => {
  const wrongRate = parseEvalWav(buildTestWav({ sampleRate: 44_100 })).info;
  assert.match(validateEvalWavFormat(wrongRate) ?? '', /expected 16000 Hz/);

  const stereo = parseEvalWav(buildTestWav({ channels: 2 })).info;
  assert.match(validateEvalWavFormat(stereo) ?? '', /expected mono/);

  const float = parseEvalWav(buildTestWav({ audioFormat: 3 })).info;
  assert.match(validateEvalWavFormat(float) ?? '', /expected PCM format/);

  const eightBit = parseEvalWav(buildTestWav({ bitsPerSample: 8 })).info;
  assert.match(validateEvalWavFormat(eightBit) ?? '', /expected 16-bit PCM/);
});

test('loadEvalWavBuffer surfaces actionable ffmpeg conversion hint', () => {
  const stereoWav = buildTestWav({ channels: 2 });
  assert.throws(
    () => loadEvalWavBuffer(stereoWav),
    /ffmpeg -i input -ac 1 -ar 16000 -sample_fmt s16/
  );
});

function u32(value: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(value, 0);
  return buf;
}

function rawChunk(id: string, data: Buffer, padOdd = true): Buffer {
  const pad =
    padOdd && data.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0);
  return Buffer.concat([
    Buffer.from(id, 'ascii'),
    u32(data.length),
    data,
    pad,
  ]);
}

function rawWav(chunks: Buffer[]): Buffer {
  const body = Buffer.concat(chunks);
  return Buffer.concat([
    Buffer.from('RIFF', 'ascii'),
    u32(4 + body.length),
    Buffer.from('WAVE', 'ascii'),
    body,
  ]);
}

function validFmt(options?: { sampleRate?: number }): Buffer {
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0);
  fmt.writeUInt16LE(1, 2);
  fmt.writeUInt32LE(options?.sampleRate ?? 16_000, 4);
  fmt.writeUInt32LE(32_000, 8);
  fmt.writeUInt16LE(2, 12);
  fmt.writeUInt16LE(16, 14);
  return fmt;
}

test('parseEvalWav handles odd-sized chunk padding and rejects invalid fmt/data chunks', () => {
  const oddJunk = Buffer.from('123456789', 'ascii');
  const padded = rawWav([
    rawChunk('fmt ', validFmt()),
    rawChunk('LIST', oddJunk),
    rawChunk('data', Buffer.alloc(4, 7)),
  ]);
  const parsed = parseEvalWav(padded);
  assert.equal(parsed.info.dataLength, 4);
  assert.equal(parsed.pcm.length, 4);
  assert.ok(parsed.pcm.every((byte) => byte === 7));

  const shortFmt = rawWav([
    rawChunk('fmt ', Buffer.alloc(14)),
    rawChunk('data', Buffer.alloc(4)),
  ]);
  assert.throws(() => parseEvalWav(shortFmt), /fmt chunk is too small/);

  const missingFmt = rawWav([
    rawChunk('LIST', Buffer.alloc(20)),
    rawChunk('data', Buffer.alloc(4)),
  ]);
  assert.throws(() => parseEvalWav(missingFmt), /missing a "fmt " chunk/);

  const missingData = rawWav([
    rawChunk('fmt ', validFmt()),
    rawChunk('LIST', Buffer.alloc(20)),
  ]);
  assert.throws(() => parseEvalWav(missingData), /missing a "data" chunk/);

  const chunkOverflow = Buffer.concat([
    Buffer.from('RIFF', 'ascii'),
    u32(36),
    Buffer.from('WAVE', 'ascii'),
    Buffer.from('fmt ', 'ascii'),
    u32(40),
    validFmt().subarray(0, 8),
    Buffer.alloc(20),
  ]);
  assert.throws(() => parseEvalWav(chunkOverflow), /exceeds file bounds/);
});

test('parseEvalWav reports zero duration for zero sample rate and allows data-before-fmt chunk order', () => {
  const parsed = parseEvalWav(
    rawWav([
      rawChunk('data', Buffer.alloc(4, 1)),
      rawChunk('fmt ', validFmt({ sampleRate: 0 })),
    ])
  );
  assert.equal(parsed.info.sampleRate, 0);
  assert.equal(parsed.info.durationMs, 0);
  assert.equal(parsed.pcm.length, 4);
  assert.match(validateEvalWavFormat(parsed.info) ?? '', /expected 16000 Hz/);
});

test('validateEvalWavFormat rejects empty and odd PCM data lengths', () => {
  const empty = parseEvalWav(rawWav([
    rawChunk('fmt ', validFmt()),
    rawChunk('data', Buffer.alloc(0)),
  ]));
  assert.equal(empty.pcm.length, 0);
  assert.equal(empty.info.durationMs, 0);
  assert.match(
    validateEvalWavFormat(empty.info) ?? '',
    /non-empty 16-bit PCM data length/
  );

  const oddData = Buffer.alloc(3, 5);
  const paddedWav = rawWav([
    rawChunk('fmt ', validFmt()),
    rawChunk('data', oddData),
  ]);
  const odd = parseEvalWav(paddedWav);
  assert.equal(odd.info.dataLength, 3);
  assert.equal(odd.pcm.length, 3);
  assert.match(
    validateEvalWavFormat(odd.info) ?? '',
    /non-empty 16-bit PCM data length \(even byte count\)/
  );
  assert.throws(() => loadEvalWavBuffer(paddedWav), /even byte count/);
});

test('parseEvalWav ignores trailing partial chunk headers and handles zero bit-depth duration math', () => {
  const trailing = Buffer.concat([
    rawWav([rawChunk('fmt ', validFmt()), rawChunk('data', Buffer.alloc(4, 2))]),
    Buffer.from([1, 2, 3, 4]),
  ]);
  const parsed = parseEvalWav(trailing);
  assert.equal(parsed.pcm.length, 4);
  assert.equal(parsed.info.sampleRate, 16_000);
  assert.equal(Math.round(parsed.info.durationMs * 1000) / 1000, 0.125);

  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0);
  fmt.writeUInt16LE(1, 2);
  fmt.writeUInt32LE(16_000, 4);
  fmt.writeUInt32LE(1, 8);
  fmt.writeUInt16LE(1, 12);
  fmt.writeUInt16LE(0, 14);
  const zeroBits = parseEvalWav(
    rawWav([rawChunk('fmt ', fmt), rawChunk('data', Buffer.alloc(4, 1))])
  );
  assert.equal(zeroBits.info.bitsPerSample, 0);
  assert.equal(Math.round(zeroBits.info.durationMs * 1000) / 1000, 0.25);
  assert.match(
    validateEvalWavFormat(zeroBits.info) ?? '',
    /expected 16-bit PCM, got 0-bit/
  );
});
