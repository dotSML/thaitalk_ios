import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AudioSpeechProcessor,
  NOISE_FLOOR_MIN_AGC_OFF,
  STATIONARY_NOISE_REJECT_MS,
  analyzeFrameMetrics,
  computeAdaptiveFilterParams,
  softLimitSample,
} from './audioFilterLogic.ts';

function generateSineFrame(
  length: number,
  sampleRate: number,
  freqHz: number,
  amplitude: number,
  dcOffset = 0
): Float32Array {
  const buf = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    buf[i] =
      dcOffset + amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return buf;
}

function generateDeterministicNoiseFrame(
  length: number,
  amplitude: number,
  seedStart = 12345
): Float32Array {
  const buf = new Float32Array(length);
  let seed = seedStart >>> 0;
  for (let i = 0; i < length; i++) {
    seed = (1664525 * seed + 1013904223) >>> 0;
    const rand = (seed / 0xffffffff) * 2 - 1;
    buf[i] = rand * amplitude;
  }
  return buf;
}

test('analyzeFrameMetrics computes RMS, peak, and zero-crossing rate accurately', () => {
  const empty = analyzeFrameMetrics(new Float32Array(0));
  assert.deepEqual(empty, { rms: 0, peak: 0, zcr: 0 });

  const sine = generateSineFrame(1600, 16000, 400, 0.5);
  const metrics = analyzeFrameMetrics(sine);
  assert.ok(Math.abs(metrics.rms - 0.5 / Math.SQRT2) < 0.01);
  assert.ok(Math.abs(metrics.peak - 0.5) < 0.005);
  // 400Hz at 16kHz crosses zero ~800 times per second -> zcr ~= 800/16000 = 0.05
  assert.ok(metrics.zcr > 0.04 && metrics.zcr < 0.06);
});

test('softLimitSample preserves linear headroom below 0.85 and prevents clipping above 1.0', () => {
  assert.equal(softLimitSample(0.5), 0.5);
  assert.equal(softLimitSample(-0.84), -0.84);
  const posLimited = softLimitSample(2.5);
  const negLimited = softLimitSample(-2.5);
  assert.ok(posLimited > 0.85 && posLimited < 1.0);
  assert.ok(negLimited < -0.85 && negLimited > -1.0);
});

test('computeAdaptiveFilterParams automatically tightens filtering as room noise rises', () => {
  const quiet = computeAdaptiveFilterParams(0.002);
  const moderate = computeAdaptiveFilterParams(0.0085);
  const loud = computeAdaptiveFilterParams(0.02);

  assert.equal(quiet.ambientIntensity, 0);
  assert.ok(moderate.ambientIntensity > 0.4 && moderate.ambientIntensity < 0.6);
  assert.equal(loud.ambientIntensity, 1);

  assert.ok(loud.highPassHz > quiet.highPassHz);
  assert.ok(loud.presenceGainDb > quiet.presenceGainDb);
  assert.ok(loud.expanderRatio > quiet.expanderRatio);
  assert.ok(loud.minGateFloorGain < quiet.minGateFloorGain);
  assert.ok(loud.snrTriggerMultiplier > quiet.snrTriggerMultiplier);
});

test('AudioSpeechProcessor automatically adapts from quiet room to loud café and back without manual settings', () => {
  const proc = new AudioSpeechProcessor();
  const sr = 16000;
  const frameLen = 640; // 40ms frames

  // 1. Quiet room: stays relaxed and non-noisy
  let quietOut = null;
  for (let i = 0; i < 15; i++) {
    quietOut = proc.processFrame(
      generateDeterministicNoiseFrame(frameLen, 0.003, 100 + i * 31),
      sr
    );
  }
  assert.ok(quietOut);
  assert.equal(quietOut.isSpeech, false);
  assert.equal(quietOut.isNoisyEnvironment, false);
  assert.ok(quietOut.ambientIntensity < 0.15);

  // 2. Walk into a loud café (steady noise amplitude 0.017 + DC bias +0.25)
  let noisyOut = null;
  for (let i = 0; i < 45; i++) {
    const noisyFrame = generateDeterministicNoiseFrame(
      frameLen,
      0.017,
      1000 + i * 97
    );
    for (let j = 0; j < frameLen; j++) {
      noisyFrame[j] = (noisyFrame[j] ?? 0) + 0.25;
    }
    noisyOut = proc.processFrame(noisyFrame, sr);
  }
  assert.ok(noisyOut);
  assert.equal(noisyOut.isSpeech, false);
  assert.equal(noisyOut.uiLevel, 0);
  assert.equal(
    noisyOut.isNoisyEnvironment,
    true,
    `Expected automatic noisy room detection, got intensity=${noisyOut.ambientIntensity}`
  );

  // DC offset removed and background noise automatically suppressed
  let mean = 0;
  for (let i = 0; i < noisyOut.samples.length; i++) {
    mean += noisyOut.samples[i] ?? 0;
  }
  mean /= noisyOut.samples.length;
  assert.ok(Math.abs(mean) < 0.005, `Expected DC offset removed, got mean=${mean}`);

  const outNoiseMetrics = analyzeFrameMetrics(noisyOut.samples);
  assert.ok(
    outNoiseMetrics.rms < noisyOut.rms * 0.5,
    `Expected automatic noise suppression in café, got outRms=${outNoiseMetrics.rms} vs inRms=${noisyOut.rms}`
  );

  // 3. Foreground speech still locks cleanly and keeps hangover tail open for soft Thai/Estonian endings
  const speechFrame = generateSineFrame(frameLen, sr, 300, 0.12);
  const speechRes = proc.processFrame(speechFrame, sr);
  assert.equal(speechRes.isSpeech, true);
  assert.ok(speechRes.uiLevel > 0.15);
  assert.ok(proc.getSpeechFrameCount() >= 1);

  const quietTail = generateDeterministicNoiseFrame(frameLen, 0.003, 999);
  const tail1 = proc.processFrame(quietTail, sr); // 40ms
  const tail2 = proc.processFrame(quietTail, sr); // 80ms
  assert.equal(tail1.isSpeech, true);
  assert.equal(tail2.isSpeech, true);

  // 4. Room quiets back down -> hangover expires AND processor automatically relaxes back to quiet mode
  let relaxedOut = tail2;
  for (let i = 0; i < 30; i++) {
    relaxedOut = proc.processFrame(
      generateDeterministicNoiseFrame(frameLen, 0.003, 5000 + i * 19),
      sr
    );
  }
  assert.equal(relaxedOut.isSpeech, false);
  assert.equal(relaxedOut.isNoisyEnvironment, false);
});

test('AudioSpeechProcessor rejects isolated impulsive click spikes while idle', () => {
  const proc = new AudioSpeechProcessor();
  const sr = 16000;
  const frameLen = 640;

  // Settle noise floor
  for (let i = 0; i < 10; i++) {
    proc.processFrame(
      generateDeterministicNoiseFrame(frameLen, 0.003, 50 + i),
      sr
    );
  }

  // Single 1-sample silverware/table click (peak 0.65, RMS ~0.025 -> crest factor > 20)
  const clickFrame = new Float32Array(frameLen);
  clickFrame[120] = 0.65;
  const res = proc.processFrame(clickFrame, sr);
  assert.equal(res.isSpeech, false);
  const outMetrics = analyzeFrameMetrics(res.samples);
  assert.ok(
    outMetrics.peak < 0.25,
    `Expected click spike clamped, got peak=${outMetrics.peak}`
  );
});

test('AudioSpeechProcessor boosts quiet across-the-table speech with auto-gain without clipping', () => {
  const proc = new AudioSpeechProcessor();
  const sr = 16000;
  const frameLen = 640;

  // Quiet room baseline
  for (let i = 0; i < 12; i++) {
    proc.processFrame(
      generateDeterministicNoiseFrame(frameLen, 0.002, 200 + i),
      sr
    );
  }

  // Quiet distant speaker (amplitude 0.035 -> RMS ~0.025)
  let lastRes = null;
  for (let i = 0; i < 20; i++) {
    lastRes = proc.processFrame(
      generateSineFrame(frameLen, sr, 420, 0.035),
      sr
    );
  }
  assert.ok(lastRes);
  assert.equal(lastRes.isSpeech, true);
  const outMetrics = analyzeFrameMetrics(lastRes.samples);
  assert.ok(
    outMetrics.rms > lastRes.rms * 1.4,
    `Expected auto-gain lift for quiet speech, got outRms=${outMetrics.rms} vs inRms=${lastRes.rms}`
  );
  assert.ok(outMetrics.peak <= 1.0);
});

test('AudioSpeechProcessor freezes noiseFloor and noisyEnvironment during live playback bleed when freezeNoiseFloor is true', () => {
  const proc = new AudioSpeechProcessor();
  const sr = 16000;
  const frameLen = 640;

  // Establish quiet room baseline
  for (let i = 0; i < 15; i++) {
    proc.processFrame(
      generateDeterministicNoiseFrame(frameLen, 0.0025, 300 + i * 17),
      sr
    );
  }
  const baselineFloor = proc.getNoiseFloor();
  assert.equal(proc.isNoisyEnvironment(), false);

  // Feed 40 loud broadband playback frames with freezeNoiseFloor enabled -> floor stays frozen
  let detectedCount = 0;
  for (let i = 0; i < 40; i++) {
    const res = proc.processFrame(
      generateDeterministicNoiseFrame(frameLen, 0.02, 2000 + i * 31),
      sr,
      { freezeNoiseFloor: true }
    );
    if (res.isSpeech) detectedCount += 1;
  }
  assert.equal(proc.getNoiseFloor(), baselineFloor);
  assert.equal(proc.isNoisyEnvironment(), false);
  assert.ok(detectedCount > 0, 'Loud playback energy should still register above frozen floor');

  // Real foreground barge-in voice is still detected using the frozen baseline floor
  const bargeIn = proc.processFrame(
    generateSineFrame(frameLen, sr, 350, 0.1),
    sr,
    { freezeNoiseFloor: true }
  );
  assert.equal(bargeIn.isSpeech, true);
  assert.equal(bargeIn.noiseFloor, baselineFloor);
});

test('AudioSpeechProcessor settles steady low-frequency AC/engine drone without permanently latching speech', () => {
  const proc = new AudioSpeechProcessor(0.002);
  const sr = 16000;
  const frameLen = 640; // 40ms

  // Steady low-ZCR 120Hz drone at RMS ~0.022 for 2 seconds (50 frames)
  let lastResult = proc.processFrame(generateSineFrame(frameLen, sr, 120, 0.03), sr);
  for (let i = 0; i < 60; i++) {
    lastResult = proc.processFrame(generateSineFrame(frameLen, sr, 120, 0.03), sr);
  }
  assert.equal(
    lastResult.isRejectedNoise,
    true,
    'Steady low-frequency drone must classify as stationary noise rather than infinite speech'
  );
});

test('AudioSpeechProcessor meterOnly mode produces identical metering and VAD decisions without allocating output buffer', () => {
  const fullProc = new AudioSpeechProcessor();
  const meterProc = new AudioSpeechProcessor();
  const sr = 16000;
  const frameLen = 640;

  for (let i = 0; i < 20; i++) {
    const frame =
      i >= 10 && i <= 14
        ? generateSineFrame(frameLen, sr, 340, 0.09, 0.1)
        : generateDeterministicNoiseFrame(frameLen, 0.005, 700 + i * 23);
    const full = fullProc.processFrame(frame, sr);
    const meter = meterProc.processFrame(frame, sr, { meterOnly: true });

    assert.equal(meter.samples, frame);
    assert.ok(Math.abs(meter.rms - full.rms) < 1e-9);
    assert.ok(Math.abs(meter.noiseFloor - full.noiseFloor) < 1e-9);
    assert.equal(meter.isSpeech, full.isSpeech);
    assert.equal(meter.isNoisyEnvironment, full.isNoisyEnvironment);
    assert.ok(Math.abs(meter.uiLevel - full.uiLevel) < 1e-9);
  }
});

test('AudioSpeechProcessor normalizes ZCR at 48 kHz native browser rate so steady café noise adapts upward instead of locking speech open', () => {
  const proc = new AudioSpeechProcessor();
  const sr = 48000;
  const frameLen = 1024; // ~21.3ms AudioWorklet frame

  // 1. Quiet room baseline at 48 kHz
  for (let i = 0; i < 30; i++) {
    proc.processFrame(
      generateSineFrame(frameLen, sr, 3600, 0.003),
      sr,
      { meterOnly: true }
    );
  }
  assert.equal(proc.isNoisyEnvironment(), false);

  // 2. Steady ~3.4 kHz broadband ambient café hiss at 48 kHz (raw zcr ~= 0.14 < 0.32,
  //    but 16k-normalized zcrAt16k ~= 0.42 > 0.32 -> must adapt upward and settle isSpeech=false)
  let noisyRes = null;
  for (let i = 0; i < 90; i++) {
    noisyRes = proc.processFrame(
      generateSineFrame(frameLen, sr, 3400, 0.022),
      sr,
      { meterOnly: true }
    );
  }
  assert.ok(noisyRes);
  assert.equal(noisyRes.isSpeech, false);
  assert.equal(noisyRes.isNoisyEnvironment, true);
  assert.ok(proc.getNoiseFloor() > 0.01);
});

test('AudioSpeechProcessor adapts to loud stationary broadband noise >= 0.032 RMS instead of latching VAD permanently', () => {
  const proc = new AudioSpeechProcessor();
  const sr = 16000;
  const frameLen = 640; // 40ms

  // Loud steady broadband street/AC hiss at ~0.042 RMS
  let lastRes = null;
  for (let i = 0; i < 120; i++) {
    lastRes = proc.processFrame(
      generateDeterministicNoiseFrame(frameLen, 0.042, 4000 + i * 29),
      sr,
      { meterOnly: true }
    );
  }
  assert.ok(lastRes);
  assert.equal(
    lastRes.isSpeech,
    false,
    `Expected stationary broadband noise (rms=${lastRes.rms.toFixed(4)}, floor=${lastRes.noiseFloor.toFixed(4)}) to settle with isSpeech=false`
  );
  assert.equal(lastRes.isNoisyEnvironment, true);
});

test('AudioSpeechProcessor exposes isRawSpeech without hangover and never rejects calm AGC-leveled voiced speech as low-freq drone', () => {
  const proc = new AudioSpeechProcessor(0.003);
  const sr = 16000;
  const frameLen = 640; // 40ms

  // Calm steady voiced vowel (~280Hz, zcrAt16k = 0.035, rms ~0.025) for 2.4s (60 frames)
  let lastSpeechRes = null;
  for (let i = 0; i < 60; i++) {
    lastSpeechRes = proc.processFrame(
      generateSineFrame(frameLen, sr, 280, 0.035),
      sr,
      { meterOnly: true }
    );
  }
  assert.ok(lastSpeechRes);
  assert.equal(lastSpeechRes.isRejectedNoise, false);
  assert.equal(lastSpeechRes.isRawSpeech, true);
  assert.equal(lastSpeechRes.isSpeech, true);

  // Immediately after speech stops, isRawSpeech drops to false while isSpeech holds processor hangover
  const quietTail = proc.processFrame(
    generateDeterministicNoiseFrame(frameLen, 0.002, 888),
    sr,
    { meterOnly: true }
  );
  assert.equal(quietTail.isRawSpeech, false);
  assert.equal(quietTail.isSpeech, true);
});

test('AudioSpeechProcessor lowers AGC-off floor to NOISE_FLOOR_MIN_AGC_OFF and keeps 4s 10th-percentile floor immune to soft whispers', () => {
  assert.equal(NOISE_FLOOR_MIN_AGC_OFF, 0.0002);
  const proc = new AudioSpeechProcessor();
  const sr = 16000;
  const frameLen = 320; // 20ms

  // 1. Digital silence settles down to NOISE_FLOOR_MIN_AGC_OFF (0.0002), well below legacy 0.0015 clamp
  for (let i = 0; i < 80; i++) {
    proc.processFrame(new Float32Array(frameLen), sr, {
      meterOnly: true,
      frameDurationMs: 20,
    });
  }
  assert.ok(
    proc.getNoiseFloor() < 0.0004 && proc.getNoiseFloor() >= NOISE_FLOOR_MIN_AGC_OFF,
    `Expected AGC-off floor near 0.0002, got ${proc.getNoiseFloor()}`
  );

  // 2. Establish quiet AGC-off room (~0.0005 RMS) for 1.5s (75 frames)
  const quietProc = new AudioSpeechProcessor(0.0005);
  for (let i = 0; i < 75; i++) {
    quietProc.processFrame(
      generateDeterministicNoiseFrame(frameLen, 0.00085, 10 + i * 7),
      sr,
      { meterOnly: true, frameDurationMs: 20 }
    );
  }
  const baselineFloor = quietProc.getNoiseFloor();
  assert.ok(baselineFloor < 0.0008);

  // 3. Soft whispers (~0.003 RMS, below legacy speech threshold) for 1.5s (75 frames) must NOT drag 4s p10 floor upward
  for (let i = 0; i < 75; i++) {
    const modAmp = i % 3 === 0 ? 0.0045 : 0.0028;
    quietProc.processFrame(
      generateSineFrame(frameLen, sr, 350, modAmp),
      sr,
      { meterOnly: true, frameDurationMs: 20 }
    );
  }
  assert.ok(
    quietProc.getNoiseFloor() <= baselineFloor * 1.25,
    `Soft whispers dragged noiseFloor from ${baselineFloor} to ${quietProc.getNoiseFloor()}`
  );
});

test('AudioSpeechProcessor requires >600ms stationary steady-state before rejecting high-ZCR broadband whispers', () => {
  assert.equal(STATIONARY_NOISE_REJECT_MS, 600);
  const proc = new AudioSpeechProcessor(0.001);
  const sr = 16000;
  const frameLen = 320; // 20ms

  // 500ms (25 x 20ms) of steady high-ZCR unvoiced whispered consonant must NOT be rejected
  let midRes = null;
  for (let i = 0; i < 25; i++) {
    midRes = proc.processFrame(
      generateSineFrame(frameLen, sr, 3400, 0.02),
      sr,
      { meterOnly: true, frameDurationMs: 20 }
    );
    assert.equal(
      midRes.isRejectedNoise,
      false,
      `High-ZCR whisper should not be rejected at ${(i + 1) * 20}ms`
    );
  }

  // Continuing steady broadband noise past 600ms (to 760ms = 38 frames) DOES reject
  assert.ok(midRes);
  let lateRes = midRes;
  for (let i = 25; i < 38; i++) {
    lateRes = proc.processFrame(
      generateSineFrame(frameLen, sr, 3400, 0.02),
      sr,
      { meterOnly: true, frameDurationMs: 20 }
    );
  }
  assert.equal(lateRes.isRejectedNoise, true);
});

test('AudioSpeechProcessor exposes peak, clippedSamples, and snrDb accurately', () => {
  const proc = new AudioSpeechProcessor(0.002);
  const sr = 16000;
  const frame = new Float32Array(320);
  for (let i = 0; i < frame.length; i++) {
    frame[i] = 0.2 * Math.sin((2 * Math.PI * 440 * i) / sr);
  }
  frame[10] = 0.99;
  frame[11] = -0.985;
  frame[12] = 1.05;

  const res = proc.processFrame(frame, sr, { meterOnly: true, frameDurationMs: 20 });
  assert.equal(res.clippedSamples, 3);
  assert.ok(res.peak >= 1.05 - 1e-6);
  const expectedSnr =
    20 * Math.log10((res.rms + 1e-6) / (res.noiseFloor + 1e-6));
  assert.ok(Math.abs(res.snrDb - expectedSnr) < 1e-6);
  assert.ok(res.snrDb > 25);

  const empty = proc.processFrame(new Float32Array(0), sr);
  assert.equal(empty.peak, 0);
  assert.equal(empty.clippedSamples, 0);
  assert.equal(empty.snrDb, 0);
});
