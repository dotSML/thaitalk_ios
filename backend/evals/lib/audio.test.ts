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
