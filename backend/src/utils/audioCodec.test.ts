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
