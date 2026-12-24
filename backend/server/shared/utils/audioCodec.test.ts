import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NARROWBAND_HIGH_TO_CORE_RATIO_THRESHOLD,
  NARROWBAND_MIN_ACTIVE_FRAMES,
  NarrowbandRollOffDetector,
  StreamingFloat32Resampler,
  analyzeSpeechBandEnergy,
  assembleWavFromAudioParts,
  createSilencePcm16Base64,
  estimatePcm16ChunksDurationMs,
  extractPcmChunksFromWavBase64,
  float32ToInt16Base64,
  float32ToInt16Base64WithMetrics,
  pcmChunksToWavBase64,
  resampleFloat32,
  resolveTargetCaptureSampleRate,
} from './audioCodec.ts';
import {
  isForeignOrNoiseHallucination,
  prepareLiveTurnCommit,
} from './liveTranscriptLogic.ts';

test('pcmChunksToWavBase64 produces valid 16kHz RIFF/WAVE base64 for captured manual mic audio', () => {
  const chunk1 = float32ToInt16Base64(new Float32Array(1600).fill(0.25)); // 100ms @ 16kHz
  const chunk2 = float32ToInt16Base64(new Float32Array(1600).fill(-0.25)); // 100ms @ 16kHz

  assert.equal(estimatePcm16ChunksDurationMs([chunk1, chunk2], 16000), 200);

  const wavB64 = pcmChunksToWavBase64([chunk1, chunk2], 16000);
  assert.ok(wavB64);
  const bytes = Buffer.from(wavB64, 'base64');
  assert.equal(bytes.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(bytes.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(bytes.readUInt32LE(24), 16000);
  assert.equal(bytes.readUInt32LE(40), 6400); // 3200 samples * 2 bytes
});

test('assembleWavFromAudioParts preserves single WAV and stitches multi-part WAV clips cleanly', () => {
  const pcm1 = float32ToInt16Base64(new Float32Array(2400).fill(0.2)); // 100ms @ 24kHz
  const pcm2 = float32ToInt16Base64(new Float32Array(2400).fill(-0.2)); // 100ms @ 24kHz
  const wav1 = pcmChunksToWavBase64([pcm1], 24000)!;
  const wav2 = pcmChunksToWavBase64([pcm2], 24000)!;

  // Single WAV passes through untouched
  assert.equal(assembleWavFromAudioParts([wav1], 24000), wav1);

  // Two WAV clips stitch into a single valid WAV with combined PCM payload (9600 bytes)
  const stitched = assembleWavFromAudioParts([wav1, wav2], 24000);
  assert.ok(stitched);
  const bytes = Buffer.from(stitched, 'base64');
  assert.equal(bytes.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(bytes.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(bytes.readUInt32LE(24), 24000);
  assert.equal(bytes.readUInt32LE(40), 9600);
  assert.equal(bytes.byteLength, 44 + 9600);

  // Raw PCM part gets wrapped in a valid 24kHz WAV header
  const wrapped = assembleWavFromAudioParts([pcm1], 24000);
  assert.ok(wrapped);
  const wrappedBytes = Buffer.from(wrapped, 'base64');
  assert.equal(wrappedBytes.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wrappedBytes.readUInt32LE(40), 4800);
});

test('createSilencePcm16Base64 generates exact zeroed trailing silence for short words', () => {
  const silenceB64 = createSilencePcm16Base64(240, 16000);
  const bytes = Buffer.from(silenceB64, 'base64');
  assert.equal(bytes.length, 240 * 16 * 2); // 7680 bytes
  assert.equal(bytes.every((b) => b === 0), true);
  assert.equal(estimatePcm16ChunksDurationMs([silenceB64], 16000), 240);
});

test('short single-word replies like Yes, No, OK, ใช่, and ครับ are never rejected as hallucinations', () => {
  for (const word of ['Yes', 'yes.', 'No', 'OK', 'Yeah', 'ใช่', 'ครับ', 'ค่ะ']) {
    assert.equal(
      isForeignOrNoiseHallucination(word, 'en'),
      false,
      `Expected "${word}" to be accepted as valid speech`
    );
  }
  assert.equal(isForeignOrNoiseHallucination('Jah', 'et'), false);

  const commit = prepareLiveTurnCommit({
    speaker: 'en',
    rawIn: 'Yes',
    rawOut: 'ใช่ครับ',
    partnerLang: 'en',
  });
  assert.ok(commit);
  assert.equal(commit.originalText, 'Yes');
  assert.equal(commit.translatedText, 'ใช่ครับ');
});

test('extractPcmChunksFromWavBase64 strips RIFF header and yields even-aligned PCM chunks', () => {
  const pcm = float32ToInt16Base64(new Float32Array(6000).fill(0.3)); // 12,000 bytes
  const wav = pcmChunksToWavBase64([pcm], 24000)!;
  const chunks = extractPcmChunksFromWavBase64(wav, 4800);
  assert.equal(chunks.length, 3); // 4800 + 4800 + 2400
  const totalBytes = chunks.reduce(
    (sum, chunk) => sum + Buffer.from(chunk, 'base64').byteLength,
    0
  );
  assert.equal(totalBytes, 12000);
});

function concatFloat32(chunks: Float32Array[]): Float32Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i] ?? 0;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples.length);
}

test('StreamingFloat32Resampler passes 16kHz through untouched and preserves DC at 48kHz and 44.1kHz', () => {
  const pass = new StreamingFloat32Resampler(16000, 16000);
  const raw = new Float32Array([0.1, -0.2, 0.3, -0.4]);
  assert.equal(pass.process(raw), raw);
  assert.equal(pass.flush().length, 0);

  for (const srcRate of [48000, 44100]) {
    const resampler = new StreamingFloat32Resampler(srcRate, 16000);
    const pieces: Float32Array[] = [];
    for (let i = 0; i < 10; i++) {
      pieces.push(resampler.process(new Float32Array(960).fill(0.42)));
    }
    pieces.push(resampler.flush());
    const out = concatFloat32(pieces);
    assert.ok(out.length > 0);
    for (let i = 0; i < out.length; i++) {
      const sample = out[i] ?? 0;
      assert.ok(
        Math.abs(sample - 0.42) < 1e-5,
        `DC drift at ${srcRate}Hz index ${i}: ${sample}`
      );
    }
  }
});

test('StreamingFloat32Resampler chunked 48kHz and 44.1kHz resampling matches contiguous output with zero phase drift', () => {
  const cases: Array<{ srcRate: number; chunkSize: number }> = [
    { srcRate: 48000, chunkSize: 960 },
    { srcRate: 44100, chunkSize: 1024 },
  ];

  for (const { srcRate, chunkSize } of cases) {
    const fullInput = new Float32Array(srcRate); // exact 1 second
    for (let i = 0; i < fullInput.length; i++) {
      const t = i / srcRate;
      fullInput[i] =
        0.45 * Math.sin(2 * Math.PI * 440 * t) +
        0.35 * Math.sin(2 * Math.PI * 1200 * t);
    }

    const contiguousResampler = new StreamingFloat32Resampler(srcRate, 16000);
    const contiguous = concatFloat32([
      contiguousResampler.process(fullInput),
      contiguousResampler.flush(),
    ]);

    const chunkedResampler = new StreamingFloat32Resampler(srcRate, 16000);
    const chunkedParts: Float32Array[] = [];
    for (let offset = 0; offset < fullInput.length; offset += chunkSize) {
      chunkedParts.push(
        chunkedResampler.process(
          fullInput.subarray(offset, Math.min(fullInput.length, offset + chunkSize))
        )
      );
    }
    chunkedParts.push(chunkedResampler.flush());
    const chunked = concatFloat32(chunkedParts);

    assert.ok(
      Math.abs(chunked.length - 16000) <= 2,
      `Expected ~16000 samples at ${srcRate}Hz, got ${chunked.length}`
    );
    assert.equal(chunked.length, contiguous.length);

    let diffSq = 0;
    for (let i = 0; i < chunked.length; i++) {
      const d = (chunked[i] ?? 0) - (contiguous[i] ?? 0);
      diffSq += d * d;
    }
    const rmsDiff = Math.sqrt(diffSq / chunked.length);
    assert.ok(
      rmsDiff < 1e-4,
      `Expected chunked vs contiguous RMS diff < 1e-4 at ${srcRate}Hz, got ${rmsDiff}`
    );
  }
});

test('StreamingFloat32Resampler strongly attenuates 12kHz Nyquist-folding tones while preserving 1kHz speech band', () => {
  const srcRate = 48000;
  const makeTone = (freqHz: number) => {
    const buf = new Float32Array(srcRate / 2); // 500ms
    for (let i = 0; i < buf.length; i++) {
      buf[i] = Math.sin((2 * Math.PI * freqHz * i) / srcRate);
    }
    return buf;
  };

  const passband = new StreamingFloat32Resampler(srcRate, 16000);
  const out1k = concatFloat32([passband.process(makeTone(1000)), passband.flush()]);
  const rms1k = computeRms(out1k.subarray(64, out1k.length - 64));

  const stopband = new StreamingFloat32Resampler(srcRate, 16000);
  const out12k = concatFloat32([stopband.process(makeTone(12000)), stopband.flush()]);
  const rms12k = computeRms(out12k.subarray(64, out12k.length - 64));

  assert.ok(rms1k > 0.65, `Expected 1kHz passband RMS > 0.65, got ${rms1k}`);
  assert.ok(rms12k < 0.02, `Expected 12kHz stopband RMS < 0.02, got ${rms12k}`);
});

test('audioCodec validates RIFF/fmt/data chunks, handles out-of-order data before fmt, and guards NaN samples', () => {
  // Build a WAV where `data` appears BEFORE `fmt ` (valid RIFF ordering)
  const pcmPayload = Buffer.from([0x10, 0x20, 0x30, 0x40]);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(4 + (8 + pcmPayload.length) + (8 + 16), 4);
  header.write('WAVE', 8, 'ascii');

  const dataChunk = Buffer.alloc(8 + pcmPayload.length);
  dataChunk.write('data', 0, 'ascii');
  dataChunk.writeUInt32LE(pcmPayload.length, 4);
  pcmPayload.copy(dataChunk, 8);

  const fmtChunk = Buffer.alloc(24);
  fmtChunk.write('fmt ', 0, 'ascii');
  fmtChunk.writeUInt32LE(16, 4);
  fmtChunk.writeUInt16LE(1, 8); // PCM
  fmtChunk.writeUInt16LE(1, 10); // mono
  fmtChunk.writeUInt32LE(22050, 12); // sampleRate
  fmtChunk.writeUInt32LE(44100, 16);
  fmtChunk.writeUInt16LE(2, 20);
  fmtChunk.writeUInt16LE(16, 22);

  const outOfOrderWav = Buffer.concat([header, dataChunk, fmtChunk]).toString('base64');
  const stitched = assembleWavFromAudioParts([outOfOrderWav, outOfOrderWav], 24000);
  assert.ok(stitched);
  const stitchedBuf = Buffer.from(stitched, 'base64');
  assert.equal(stitchedBuf.readUInt32LE(24), 22050);
  assert.equal(stitchedBuf.readUInt32LE(40), 8);

  // RIFF/WAVE without any `data` chunk yields empty PCM chunks instead of slicing header metadata
  const headerOnly = Buffer.concat([header, fmtChunk]).toString('base64');
  assert.deepEqual(extractPcmChunksFromWavBase64(headerOnly), []);

  // NaN samples encode cleanly to 0 instead of throwing or producing garbage
  const nanEncoded = float32ToInt16Base64(new Float32Array([Number.NaN, 0.5]));
  const nanBytes = Buffer.from(nanEncoded, 'base64');
  assert.equal(nanBytes.readInt16LE(0), 0);
  assert.ok(nanBytes.readInt16LE(2) > 16000);
});

test('resolveTargetCaptureSampleRate preserves 8kHz narrowband BT HFP and defaults wideband to 16kHz', () => {
  assert.equal(resolveTargetCaptureSampleRate(8000), 8000);
  assert.equal(resolveTargetCaptureSampleRate(8500), 8000);
  assert.equal(resolveTargetCaptureSampleRate(7990), 8000);
  assert.equal(resolveTargetCaptureSampleRate(8501), 16000);
  assert.equal(resolveTargetCaptureSampleRate(16000), 16000);
  assert.equal(resolveTargetCaptureSampleRate(44100), 16000);
  assert.equal(resolveTargetCaptureSampleRate(48000), 16000);
  assert.equal(resolveTargetCaptureSampleRate(0), 16000);
  assert.equal(resolveTargetCaptureSampleRate(Number.NaN), 16000);
});

test('StreamingFloat32Resampler preserves native 8kHz without fake linear upsampling when targetSampleRate is 8000', () => {
  const resampler8k = new StreamingFloat32Resampler(8000, 8000);
  const input8k = new Float32Array([0.1, -0.35, 0.6, -0.2, 0.05]);
  const out8k = resampler8k.process(input8k);
  assert.equal(out8k, input8k);
  assert.equal(resampler8k.flush().length, 0);

  // Sub-8kHz source with targetSampleRate=8000 also passes through without fake upsampling
  const resamplerSub8k = new StreamingFloat32Resampler(7800, 8000);
  assert.equal(resamplerSub8k.process(input8k), input8k);

  // 48kHz -> 8kHz downsampling still decimates cleanly with 6:1 ratio
  const downTo8k = new StreamingFloat32Resampler(48000, 8000);
  const tone48k = new Float32Array(48000);
  for (let i = 0; i < tone48k.length; i++) {
    tone48k[i] = 0.5 * Math.sin((2 * Math.PI * 600 * i) / 48000);
  }
  const outDown = concatFloat32([downTo8k.process(tone48k), downTo8k.flush()]);
  assert.ok(Math.abs(outDown.length - 8000) <= 2);
  assert.ok(computeRms(outDown.subarray(64, outDown.length - 64)) > 0.3);
});

test('float32ToInt16Base64WithMetrics reports exact peak, clippedSamples >= 0.98, and matching base64', () => {
  const samples = new Float32Array([
    0.2,
    -0.97,
    0.98,
    -0.995,
    1.15,
    Number.NaN,
    -0.5,
  ]);
  const res = float32ToInt16Base64WithMetrics(samples);
  assert.equal(res.base64, float32ToInt16Base64(samples));
  assert.ok(Math.abs(res.peak - 1.15) < 1e-6);
  assert.equal(res.clippedSamples, 3); // 0.98, -0.995, 1.15

  const clean = float32ToInt16Base64WithMetrics(new Float32Array([0.1, -0.4, 0.75]));
  assert.equal(clean.clippedSamples, 0);
  assert.ok(Math.abs(clean.peak - 0.75) < 1e-6);
});

test('NarrowbandRollOffDetector detects true brickwall 8kHz narrowband audio at 48kHz, ignores vowel-heavy wideband speech, and recovers on wideband', () => {
  assert.equal(NARROWBAND_MIN_ACTIVE_FRAMES, 75);
  assert.equal(NARROWBAND_HIGH_TO_CORE_RATIO_THRESHOLD, 0.0008);

  const sr = 48000;
  const frameLen = 960; // 20ms @ 48kHz

  const makeBrickwallNarrowbandFrame = (frameIdx: number) => {
    const buf = new Float32Array(frameLen);
    const offset = frameIdx * frameLen;
    for (let i = 0; i < frameLen; i++) {
      const t = (offset + i) / sr;
      // True 8 kHz HFP brickwall core speech frequencies (zero >3.6 kHz energy, ratio < 0.0005)
      buf[i] =
        0.16 * Math.sin(2 * Math.PI * 400 * t) +
        0.1 * Math.sin(2 * Math.PI * 1200 * t) +
        0.02 * Math.sin(2 * Math.PI * 2200 * t);
    }
    return buf;
  };

  const makeVowelHeavyWidebandFrame = (frameIdx: number) => {
    const buf = new Float32Array(frameLen);
    const offset = frameIdx * frameLen;
    for (let i = 0; i < frameLen; i++) {
      const t = (offset + i) / sr;
      // Normal vowel-heavy wideband speech on a phone mic (low upper-band energy, ratio ~ 0.003-0.01)
      buf[i] =
        0.16 * Math.sin(2 * Math.PI * 400 * t) +
        0.1 * Math.sin(2 * Math.PI * 1200 * t) +
        0.015 * Math.sin(2 * Math.PI * 4600 * t);
    }
    return buf;
  };

  const makeWidebandFrame = (frameIdx: number) => {
    const buf = new Float32Array(frameLen);
    const offset = frameIdx * frameLen;
    for (let i = 0; i < frameLen; i++) {
      const t = (offset + i) / sr;
      // Core speech + upper formant / sibilant wideband energy (4600Hz + 5800Hz)
      buf[i] =
        0.16 * Math.sin(2 * Math.PI * 400 * t) +
        0.1 * Math.sin(2 * Math.PI * 1200 * t) +
        0.05 * Math.sin(2 * Math.PI * 4600 * t) +
        0.04 * Math.sin(2 * Math.PI * 5800 * t);
    }
    return buf;
  };

  // Helper sanity checks
  const nbAnalysis = analyzeSpeechBandEnergy(makeBrickwallNarrowbandFrame(0), sr);
  const vowelWbAnalysis = analyzeSpeechBandEnergy(
    makeVowelHeavyWidebandFrame(0),
    sr
  );
  const wbAnalysis = analyzeSpeechBandEnergy(makeWidebandFrame(0), sr);
  assert.ok(nbAnalysis.highToCoreRatio < 0.0005);
  assert.ok(
    vowelWbAnalysis.highToCoreRatio >= 0.003 &&
      vowelWbAnalysis.highToCoreRatio <= 0.01
  );
  assert.ok(wbAnalysis.highToCoreRatio > 0.05);

  const detector = new NarrowbandRollOffDetector();

  // Ignores low-level silence (< 0.008 RMS) and < 16kHz frames
  for (let i = 0; i < 80; i++) {
    detector.pushFrame(new Float32Array(frameLen).fill(0.001), sr);
    detector.pushFrame(makeBrickwallNarrowbandFrame(i), 8000);
  }
  assert.equal(detector.getState().activeFrames, 0);
  assert.equal(detector.getState().narrowbandDetected, false);

  // Feed 74 narrowband frames -> not ready yet
  for (let i = 0; i < NARROWBAND_MIN_ACTIVE_FRAMES - 1; i++) {
    const state = detector.pushFrame(makeBrickwallNarrowbandFrame(i), sr);
    assert.equal(state.ready, false);
    assert.equal(state.narrowbandDetected, false);
  }

  // 75th active frame -> ready and detects true brickwall narrowband roll-off
  const detected = detector.pushFrame(
    makeBrickwallNarrowbandFrame(NARROWBAND_MIN_ACTIVE_FRAMES),
    sr
  );
  assert.equal(detected.ready, true);
  assert.equal(detected.narrowbandDetected, true);
  assert.ok(detected.highToCoreRatio < 0.0005);

  // Later wideband speech frames recover narrowbandDetected back to false cleanly
  for (let i = 0; i < 25; i++) {
    detector.pushFrame(makeWidebandFrame(i), sr);
  }
  const recovered = detector.getState();
  assert.equal(recovered.ready, true);
  assert.equal(recovered.narrowbandDetected, false);

  // Normal vowel-heavy wideband speech (ratio ~ 0.003-0.01) must NOT trigger narrowbandDetected
  const vowelDetector = new NarrowbandRollOffDetector();
  for (let i = 0; i < NARROWBAND_MIN_ACTIVE_FRAMES + 10; i++) {
    vowelDetector.pushFrame(makeVowelHeavyWidebandFrame(i), sr);
  }
  assert.equal(vowelDetector.getState().ready, true);
  assert.equal(vowelDetector.getState().narrowbandDetected, false);
  assert.ok(
    vowelDetector.getState().highToCoreRatio >= 0.003 &&
      vowelDetector.getState().highToCoreRatio <= 0.01
  );

  // Genuine wideband speech at 48kHz must NOT trigger narrowband detection
  const wbDetector = new NarrowbandRollOffDetector();
  for (let i = 0; i < NARROWBAND_MIN_ACTIVE_FRAMES + 10; i++) {
    wbDetector.pushFrame(makeWidebandFrame(i), sr);
  }
  assert.equal(wbDetector.getState().ready, true);
  assert.equal(wbDetector.getState().narrowbandDetected, false);
});

function makeChunk(id: string, body: Buffer, declaredSize = body.length): Buffer {
  const header = Buffer.alloc(8);
  header.write(id, 0, 'ascii');
  header.writeUInt32LE(declaredSize, 4);
  const pad = declaredSize % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0);
  return Buffer.concat([header, body, pad]);
}

function makeRiff(...chunks: Buffer[]): Buffer {
  const payload = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(4 + payload.length, 4);
  header.write('WAVE', 8, 'ascii');
  return Buffer.concat([header, payload]);
}

function makeFmtBody(
  sampleRate: number,
  channels = 1,
  bitsPerSample = 16,
  audioFormat = 1
): Buffer {
  const body = Buffer.alloc(16);
  body.writeUInt16LE(audioFormat, 0);
  body.writeUInt16LE(channels, 2);
  body.writeUInt32LE(sampleRate, 4);
  body.writeUInt32LE(sampleRate * channels * 2, 8);
  body.writeUInt16LE(channels * 2, 12);
  body.writeUInt16LE(bitsPerSample, 14);
  return body;
}

function makeWav(
  sampleRate: number,
  pcmBytes: Buffer,
  options: { channels?: number; bits?: number; format?: number } = {}
): Buffer {
  return makeRiff(
    makeChunk(
      'fmt ',
      makeFmtBody(sampleRate, options.channels ?? 1, options.bits ?? 16, options.format ?? 1)
    ),
    makeChunk('data', pcmBytes)
  );
}

test('audioCodec handles corrupt/truncated fmt chunks, odd chunk padding, multiple fmt/data chunks, and overflow guards', () => {
  const pcm = Buffer.from([0x10, 0x20, 0x30, 0x40]);

  // 1. fmt declares size 8 but 16 valid fmt bytes are physically available.
  //    Current parser reads all 16 bytes anyway (sampleRate 22050), then advances by
  //    the declared 8 bytes into the middle of fmt and never finds the data chunk.
  const fullFmtBody = makeFmtBody(22050);
  const size8FmtWav = makeRiff(
    makeChunk('fmt ', fullFmtBody, 8),
    makeChunk('data', pcm)
  );
  assert.deepEqual(extractPcmChunksFromWavBase64(size8FmtWav.toString('base64')), []);
  const rawPart = Buffer.from([0x01, 0x02]).toString('base64');
  const stitchedFromSize8 = assembleWavFromAudioParts(
    [size8FmtWav.toString('base64'), rawPart],
    24000
  );
  assert.ok(stitchedFromSize8);
  const stitchedSize8Buf = Buffer.from(stitchedFromSize8, 'base64');
  // sampleRate was parsed despite declared chunk size 8; PCM came only from rawPart
  assert.equal(stitchedSize8Buf.readUInt32LE(24), 22050);
  assert.equal(stitchedSize8Buf.readUInt32LE(40), 2);

  // 2. fmt declares size 14 with 14 physically valid bytes followed immediately by data:
  //    bitsPerSample reads into the next chunk header ("da" = 0x6164), so isMonoPcm16 is false
  //    and PCM is dropped even though sampleRate 16000 is still selected.
  const fmt14Body = makeFmtBody(16000).subarray(0, 14);
  const dataChunk = makeChunk('data', pcm);
  const size14FmtWav = makeRiff(makeChunk('fmt ', fmt14Body, 14), dataChunk);
  assert.deepEqual(extractPcmChunksFromWavBase64(size14FmtWav.toString('base64')), []);
  const stitchedFromSize14 = assembleWavFromAudioParts(
    [size14FmtWav.toString('base64'), rawPart],
    24000
  );
  assert.ok(stitchedFromSize14);
  const stitchedSize14Buf = Buffer.from(stitchedFromSize14, 'base64');
  assert.equal(stitchedSize14Buf.readUInt32LE(24), 16000);
  assert.equal(stitchedSize14Buf.readUInt32LE(40), 2);

  // 3. Odd-sized unknown chunk padding is skipped, and odd data chunk length trims last byte
  const oddChunkWav = makeRiff(
    makeChunk('fmt ', makeFmtBody(16000)),
    makeChunk('JUNK', Buffer.from('abcde'), 5),
    makeChunk('data', Buffer.from([0x10, 0x20, 0x30, 0x40, 0x50]), 5)
  );
  const oddChunks = extractPcmChunksFromWavBase64(oddChunkWav.toString('base64'));
  assert.equal(oddChunks.length, 1);
  assert.deepEqual(Buffer.from(oddChunks[0]!, 'base64'), Buffer.from([0x10, 0x20, 0x30, 0x40]));

  // 4. Multiple fmt/data chunks: last fmt wins for sampleRate/isMonoPcm16, first data wins
  const multiChunkWav = makeRiff(
    makeChunk('fmt ', makeFmtBody(16000)),
    makeChunk('data', Buffer.from([0x11, 0x22, 0x33, 0x44])),
    makeChunk('fmt ', makeFmtBody(8000)),
    makeChunk('data', Buffer.from([0x55, 0x66]))
  );
  const multiPcm = extractPcmChunksFromWavBase64(multiChunkWav.toString('base64'), 9600);
  assert.equal(multiPcm.length, 1);
  assert.deepEqual(Buffer.from(multiPcm[0]!, 'base64'), Buffer.from([0x11, 0x22, 0x33, 0x44]));
  const stitchedMulti = assembleWavFromAudioParts(
    [multiChunkWav.toString('base64'), Buffer.from([0x77, 0x88]).toString('base64')],
    24000
  );
  assert.ok(stitchedMulti);
  const stitchedMultiBuf = Buffer.from(stitchedMulti, 'base64');
  assert.equal(stitchedMultiBuf.readUInt32LE(24), 8000);
  assert.deepEqual(
    stitchedMultiBuf.subarray(44),
    Buffer.from([0x11, 0x22, 0x33, 0x44, 0x77, 0x88])
  );

  // 5. Huge chunkSize breaks scan before later data chunk; huge chunkSize still skips past buffer
  const hugeHeader = Buffer.alloc(8);
  hugeHeader.write('BIG ', 0, 'ascii');
  hugeHeader.writeUInt32LE(0xffffffff, 4);
  const hugeChunkWav = makeRiff(
    makeChunk('fmt ', makeFmtBody(12000)),
    hugeHeader,
    makeChunk('data', pcm)
  );
  assert.deepEqual(extractPcmChunksFromWavBase64(hugeChunkWav.toString('base64')), []);
  const stitchedHuge = assembleWavFromAudioParts(
    [hugeChunkWav.toString('base64'), rawPart],
    24000
  );
  assert.ok(stitchedHuge);
  const stitchedHugeBuf = Buffer.from(stitchedHuge, 'base64');
  assert.equal(stitchedHugeBuf.readUInt32LE(24), 12000);
  assert.equal(stitchedHugeBuf.readUInt32LE(40), 2);

  // 6. Zero-size unknown chunk advances exactly 8 bytes (does not break/hang) and reaches data
  const zeroChunkWav = makeRiff(
    makeChunk('fmt ', makeFmtBody(16000)),
    makeChunk('ZERO', Buffer.alloc(0), 0),
    makeChunk('data', Buffer.from([0x21, 0x43]))
  );
  const zeroChunks = extractPcmChunksFromWavBase64(zeroChunkWav.toString('base64'));
  assert.equal(zeroChunks.length, 1);
  assert.deepEqual(Buffer.from(zeroChunks[0]!, 'base64'), Buffer.from([0x21, 0x43]));
});

test('assembleWavFromAudioParts handles mixed raw/WAV/empty/odd parts and first-WAV sample-rate selection', () => {
  assert.equal(assembleWavFromAudioParts([]), undefined);
  assert.equal(assembleWavFromAudioParts(['', '   ', '!!!']), undefined);

  // Single-part edge cases
  assert.equal(assembleWavFromAudioParts(['!!!']), undefined);
  assert.equal(assembleWavFromAudioParts([Buffer.from([0x7f]).toString('base64')]), undefined);
  const singleRawOdd = assembleWavFromAudioParts(
    [Buffer.from([0x10, 0x20, 0x30]).toString('base64')],
    16000
  );
  assert.ok(singleRawOdd);
  const singleRawOddBuf = Buffer.from(singleRawOdd, 'base64');
  assert.equal(singleRawOddBuf.readUInt32LE(24), 16000);
  assert.equal(singleRawOddBuf.readUInt32LE(40), 2);
  assert.deepEqual(singleRawOddBuf.subarray(44), Buffer.from([0x10, 0x20]));

  // Single WAV passes through untouched (trimmed), even header-only WAV with no audio data
  const headerOnlyWav = makeRiff(makeChunk('fmt ', makeFmtBody(48000)));
  const headerOnlyB64 = headerOnlyWav.toString('base64');
  assert.equal(assembleWavFromAudioParts([`  ${headerOnlyB64}  `], 24000), headerOnlyB64);

  // Mixed parts: empty/whitespace skipped; raw odd trimmed; first parsed WAV sample rate
  // wins over later WAV sample rates, while PCM concatenates in original order.
  const rawOdd = Buffer.from([1, 2, 3]).toString('base64');
  const wav1 = makeWav(22050, Buffer.from([4, 5, 6, 7])).toString('base64');
  const wav2 = makeWav(48000, Buffer.from([8, 9])).toString('base64');
  const rawEven = Buffer.from([10, 11]).toString('base64');
  const mixed = assembleWavFromAudioParts(
    ['', '  ', rawOdd, wav1, '', wav2, rawEven],
    24000
  );
  assert.ok(mixed);
  const mixedBuf = Buffer.from(mixed, 'base64');
  assert.equal(mixedBuf.readUInt32LE(24), 22050);
  assert.equal(mixedBuf.readUInt32LE(40), 10);
  assert.deepEqual(
    mixedBuf.subarray(44),
    Buffer.from([1, 2, 4, 5, 6, 7, 8, 9, 10, 11])
  );

  // Non-mono (stereo) first WAV still supplies its sampleRate even though its PCM is dropped;
  // second mono WAV contributes PCM under the first WAV's sampleRate.
  const stereoWav = makeWav(48000, Buffer.from([1, 2, 3, 4]), { channels: 2 }).toString('base64');
  const monoWav = makeWav(16000, Buffer.from([0xaa, 0xbb])).toString('base64');
  const stereoFirst = assembleWavFromAudioParts([stereoWav, monoWav], 24000);
  assert.ok(stereoFirst);
  const stereoFirstBuf = Buffer.from(stereoFirst, 'base64');
  assert.equal(stereoFirstBuf.readUInt32LE(24), 48000);
  assert.equal(stereoFirstBuf.readUInt32LE(40), 2);
  assert.deepEqual(stereoFirstBuf.subarray(44), Buffer.from([0xaa, 0xbb]));

  // WAV with sampleRate 0 does not claim foundSampleRate; later WAV sampleRate is selected
  const zeroRateWav = makeWav(0, Buffer.from([0x11, 0x22])).toString('base64');
  const laterMonoWav = makeWav(32000, Buffer.from([0x33, 0x44])).toString('base64');
  const fallbackRate = assembleWavFromAudioParts([zeroRateWav, laterMonoWav], 24000);
  assert.ok(fallbackRate);
  const fallbackRateBuf = Buffer.from(fallbackRate, 'base64');
  assert.equal(fallbackRateBuf.readUInt32LE(24), 32000);
  assert.deepEqual(fallbackRateBuf.subarray(44), Buffer.from([0x11, 0x22, 0x33, 0x44]));
});

test('createSilencePcm16Base64 clamps duration/sampleCount boundaries and handles invalid inputs', () => {
  const decodeSamples = (b64: string) => Buffer.from(b64, 'base64').length / 2;

  // Below 20ms clamps up to 20ms -> 320 samples at 16kHz
  assert.equal(decodeSamples(createSilencePcm16Base64(19, 16000)), 320);
  assert.equal(decodeSamples(createSilencePcm16Base64(0, 16000)), 320);
  assert.equal(decodeSamples(createSilencePcm16Base64(-100, 16000)), 320);
  // Exact 20ms and 1000ms boundaries
  assert.equal(decodeSamples(createSilencePcm16Base64(20, 16000)), 320);
  assert.equal(decodeSamples(createSilencePcm16Base64(1000, 16000)), 16000);
  // Above 1000ms clamps down to 1000ms
  assert.equal(decodeSamples(createSilencePcm16Base64(1001, 16000)), 16000);
  assert.equal(decodeSamples(createSilencePcm16Base64(999.6, 16000)), 16000);
  // Floor of 160 samples applies at low sample rates
  assert.equal(decodeSamples(createSilencePcm16Base64(20, 100)), 160);
  assert.equal(decodeSamples(createSilencePcm16Base64(20, 0)), 160);
  assert.equal(decodeSamples(createSilencePcm16Base64(20, 16)), 160);
  // Non-finite duration yields NaN sample count -> empty Float32Array -> empty base64
  assert.equal(createSilencePcm16Base64(Number.NaN, 16000), '');
  // Output is always zero-filled 16-bit PCM
  const silenceBytes = Buffer.from(createSilencePcm16Base64(240, 16000), 'base64');
  assert.equal(silenceBytes.length, 240 * 32);
  assert.equal(silenceBytes.every((b) => b === 0), true);
});

test('resampleFloat32 upsamples linearly, passes through equal/invalid rates by identity, and downsamples constants', () => {
  const empty = new Float32Array(0);
  assert.equal(resampleFloat32(empty, 8000, 16000), empty);

  const input = new Float32Array([0, 1, 0, -1]);
  // equal rounded rates and invalid rates return the exact same array reference
  assert.equal(resampleFloat32(input, 16000, 16000), input);
  assert.equal(resampleFloat32(input, 16000, 16000.4), input);
  assert.equal(resampleFloat32(input, 0, 16000), input);
  assert.equal(resampleFloat32(input, 8000, 0), input);
  assert.equal(resampleFloat32(input, Number.NaN, 16000), input);
  assert.equal(resampleFloat32(input, 8000, Number.POSITIVE_INFINITY), input);

  // Upsampling ratio < 1: 8k -> 16k linear interpolation with edge hold
  const up = resampleFloat32(input, 8000, 16000);
  assert.deepEqual(Array.from(up), [0, 0.5, 1, 0.5, 0, -0.5, -1, -1]);
  const single = resampleFloat32(new Float32Array([0.3]), 8000, 16000);
  assert.equal(single.length, 2);
  assert.ok(Math.abs((single[0] ?? 0) - 0.3) < 1e-6);
  assert.ok(Math.abs((single[1] ?? 0) - 0.3) < 1e-6);

  // Downsampling ratio > 1: constant signal preserved, output length rounded
  const constant = new Float32Array(12).fill(0.5);
  const down = resampleFloat32(constant, 48000, 16000);
  assert.equal(down.length, 4);
  for (const value of down) {
    assert.ok(Math.abs(value - 0.5) < 1e-6);
  }
});

test('StreamingFloat32Resampler upsampling, partial-chunk flush, rate reset, and pass-through transitions', () => {
  // 8k -> 16k upsampling with partial process output and flush tails
  const up = new StreamingFloat32Resampler(8000, 16000);
  assert.equal(up.getSourceSampleRate(), 8000);
  assert.equal(up.getTargetSampleRate(), 16000);
  const first = up.process(new Float32Array([0, 1]));
  assert.deepEqual(Array.from(first), [0, 0.5]);
  const flushed = up.flush();
  assert.deepEqual(Array.from(flushed), [1, 1]);
  // flush resets buffer but preserves configured rates
  assert.equal(up.getSourceSampleRate(), 8000);
  assert.equal(up.getTargetSampleRate(), 16000);
  assert.equal(up.process(new Float32Array(0)).length, 0);

  // Single sample produces no immediate output, then flush emits interpolated pair
  const tiny = new StreamingFloat32Resampler(8000, 16000);
  assert.equal(tiny.process(new Float32Array([0.5])).length, 0);
  assert.deepEqual(Array.from(tiny.flush()), [0.5, 0.5]);

  // Chunked single-sample process matches contiguous [0, 1] output
  const chunked = new StreamingFloat32Resampler(8000, 16000);
  const p1 = chunked.process(new Float32Array([0]));
  const p2 = chunked.process(new Float32Array([1]));
  const p3 = chunked.flush();
  assert.deepEqual(Array.from(p1), []);
  assert.deepEqual(Array.from(p2), [0, 0.5]);
  assert.deepEqual(Array.from(p3), [1, 1]);

  // reset(source, target) clears buffered phase and switches ratio to downsample
  const switching = new StreamingFloat32Resampler(8000, 16000);
  switching.process(new Float32Array([0, 1]));
  switching.reset(48000, 16000);
  assert.equal(switching.getSourceSampleRate(), 48000);
  assert.equal(switching.getTargetSampleRate(), 16000);
  const downChunk = switching.process(new Float32Array(48).fill(0.5));
  assert.equal(downChunk.length, 13);
  assert.ok(downChunk.every((v) => Math.abs(v - 0.5) < 1e-6));
  const downFlush = switching.flush();
  assert.equal(downFlush.length, 3);
  assert.ok(downFlush.every((v) => Math.abs(v - 0.5) < 1e-6));

  // reset() with no args preserves current source/target rates; invalid rates become pass-through
  switching.reset();
  assert.equal(switching.getSourceSampleRate(), 48000);
  assert.equal(switching.getTargetSampleRate(), 16000);

  switching.reset(Number.NaN, 16000);
  assert.equal(Number.isNaN(switching.getSourceSampleRate()), true);
  const raw = new Float32Array([0.1, -0.2]);
  assert.equal(switching.process(raw), raw);
  assert.equal(switching.flush().length, 0);

  switching.reset(8000, 8000);
  assert.equal(switching.process(raw), raw);
  switching.reset(4000, 8000);
  assert.equal(switching.process(raw), raw);
  switching.reset(16000, 16000.2);
  assert.equal(switching.process(raw), raw);
  switching.reset(0, 16000);
  assert.equal(switching.process(raw), raw);
  switching.reset(48000, -1);
  assert.equal(switching.process(raw), raw);

  // reset with only source rate keeps existing target rate
  const partialReset = new StreamingFloat32Resampler(48000, 16000);
  partialReset.reset(32000);
  assert.equal(partialReset.getSourceSampleRate(), 32000);
  assert.equal(partialReset.getTargetSampleRate(), 16000);
});

test('audioCodec accepts WAV chunks with data before fmt while honoring the later fmt metadata', () => {
  const pcm = Buffer.from([0x11, 0x22, 0x33, 0x44, 0x55, 0x66]);
  const dataBeforeFmtMono = makeRiff(
    makeChunk('data', pcm),
    makeChunk('fmt ', makeFmtBody(16000))
  );
  const chunks = extractPcmChunksFromWavBase64(
    dataBeforeFmtMono.toString('base64'),
    9600
  );
  assert.equal(chunks.length, 1);
  assert.deepEqual(Buffer.from(chunks[0]!, 'base64'), pcm);

  const assembled = assembleWavFromAudioParts(
    [dataBeforeFmtMono.toString('base64')],
    24000
  );
  // Single-part WAV passes through untouched; multi-part reassembles using discovered fmt rate.
  assert.equal(assembled, dataBeforeFmtMono.toString('base64'));
  const multi = assembleWavFromAudioParts(
    [dataBeforeFmtMono.toString('base64'), Buffer.from([0x77, 0x88]).toString('base64')],
    24000
  );
  assert.ok(multi);
  const multiBuf = Buffer.from(multi, 'base64');
  assert.equal(multiBuf.readUInt32LE(24), 16000);
  assert.deepEqual(multiBuf.subarray(44), Buffer.concat([pcm, Buffer.from([0x77, 0x88])]));

  // A stereo fmt appearing AFTER data still invalidates the previously captured PCM.
  const dataBeforeStereoFmt = makeRiff(
    makeChunk('data', pcm),
    makeChunk('fmt ', makeFmtBody(48000, 2))
  );
  assert.deepEqual(
    extractPcmChunksFromWavBase64(dataBeforeStereoFmt.toString('base64')),
    []
  );
  const stereoMulti = assembleWavFromAudioParts(
    [dataBeforeStereoFmt.toString('base64'), Buffer.from([0x99, 0xaa]).toString('base64')],
    24000
  );
  assert.ok(stereoMulti);
  const stereoBuf = Buffer.from(stereoMulti, 'base64');
  assert.equal(stereoBuf.readUInt32LE(24), 48000);
  assert.deepEqual(stereoBuf.subarray(44), Buffer.from([0x99, 0xaa]));
});
