import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LIMITER_RATIO,
  DEFAULT_LIMITER_THRESHOLD_DB,
  DEFAULT_LIVE_SPEECH_GAIN,
  FULL_DUPLEX_LIMITER_RATIO,
  FULL_DUPLEX_LIMITER_THRESHOLD_DB,
  FULL_DUPLEX_LIVE_SPEECH_GAIN,
  TTS_ONSET_RAMP_SEC,
  TTS_ONSET_START_GAIN,
  computePcm16Base64Rms,
  computeSpeechPlaybackGain,
  resolveLiveOutputBusConfig,
  shouldIgnoreUpstreamLiveInterruption,
  shouldResumeAudioContextState,
} from './audioPlaybackLogic.ts';

test('shouldResumeAudioContextState catches both suspended and iOS interrupted states', () => {
  assert.equal(shouldResumeAudioContextState('suspended'), true);
  assert.equal(shouldResumeAudioContextState('interrupted'), true);
  assert.equal(shouldResumeAudioContextState('running'), false);
  assert.equal(shouldResumeAudioContextState('closed'), false);
  assert.equal(shouldResumeAudioContextState(undefined), false);
});

test('computePcm16Base64Rms measures silence vs active speech PCM accurately', () => {
  assert.equal(computePcm16Base64Rms(''), 0);
  // Corrupt base64 returns 0 safely instead of throwing
  assert.equal(computePcm16Base64Rms('!!!invalid!!!'), 0);

  const silence = Buffer.alloc(64);
  assert.equal(computePcm16Base64Rms(silence.toString('base64')), 0);

  const tone = Buffer.alloc(64);
  for (let i = 0; i < 32; i++) {
    tone.writeInt16LE(16384, i * 2);
  }
  const rms = computePcm16Base64Rms(tone.toString('base64'));
  assert.ok(Math.abs(rms - 0.5) < 0.001);
});

test('computeSpeechPlaybackGain boosts quiet TTS voices while leaving silence untouched', () => {
  // Silence stays at unity
  assert.equal(computeSpeechPlaybackGain(new Float32Array(256)), 1);

  // Quiet -18.4 dBFS English voice (~0.12 RMS) gets ~2.83x lift (clamped <= 2.85)
  const quiet = new Float32Array(512).fill(0.12);
  const quietGain = computeSpeechPlaybackGain(quiet);
  assert.ok(quietGain > 2.7 && quietGain <= 2.85);

  // Moderate -12.5 dBFS Thai voice (~0.24 RMS) gets ~1.42x lift
  const moderate = new Float32Array(512).fill(0.24);
  const modGain = computeSpeechPlaybackGain(moderate);
  assert.ok(modGain > 1.35 && modGain < 1.5);

  // Already-loud speech (~0.45 RMS) clamps cleanly to minGain (1.25)
  const loud = new Float32Array(512).fill(0.45);
  assert.equal(computeSpeechPlaybackGain(loud), 1.25);
});

function ignoreInterruptionParams(
  overrides: Partial<Parameters<typeof shouldIgnoreUpstreamLiveInterruption>[0]> = {}
): Parameters<typeof shouldIgnoreUpstreamLiveInterruption>[0] {
  return {
    turnMode: 'auto',
    activeSourcesCount: 2,
    voiceOutputMuted: false,
    finishingTurn: false,
    ...overrides,
  };
}

test('shouldIgnoreUpstreamLiveInterruption protects active Auto Live voice output from echo-induced cutoffs', () => {
  assert.equal(
    shouldIgnoreUpstreamLiveInterruption(ignoreInterruptionParams()),
    true
  );

  // Never ignores when silent, muted, manual mode, or finishing turn
  assert.equal(
    shouldIgnoreUpstreamLiveInterruption(
      ignoreInterruptionParams({ activeSourcesCount: 0 })
    ),
    false
  );
  assert.equal(
    shouldIgnoreUpstreamLiveInterruption(
      ignoreInterruptionParams({ voiceOutputMuted: true })
    ),
    false
  );
  assert.equal(
    shouldIgnoreUpstreamLiveInterruption(
      ignoreInterruptionParams({ turnMode: 'manual' })
    ),
    false
  );
  assert.equal(
    shouldIgnoreUpstreamLiveInterruption(
      ignoreInterruptionParams({ finishingTurn: true })
    ),
    false
  );
});

test('resolveLiveOutputBusConfig returns linear AEC-friendly full-duplex bus settings and 200ms onset ramp', () => {
  assert.equal(FULL_DUPLEX_LIVE_SPEECH_GAIN, 1.1);
  assert.equal(FULL_DUPLEX_LIMITER_THRESHOLD_DB, -1.5);
  assert.equal(FULL_DUPLEX_LIMITER_RATIO, 6);
  assert.equal(TTS_ONSET_RAMP_SEC, 0.2);
  assert.equal(TTS_ONSET_START_GAIN, 0.08);

  const fullDuplex = resolveLiveOutputBusConfig(true);
  assert.deepEqual(fullDuplex, {
    gain: 1.1,
    limiterThresholdDb: -1.5,
    limiterRatio: 6,
    onsetRampSec: 0.2,
    onsetStartGain: 0.08,
  });

  const halfDuplex = resolveLiveOutputBusConfig(false);
  assert.deepEqual(halfDuplex, {
    gain: DEFAULT_LIVE_SPEECH_GAIN,
    limiterThresholdDb: DEFAULT_LIMITER_THRESHOLD_DB,
    limiterRatio: DEFAULT_LIMITER_RATIO,
    onsetRampSec: 0.2,
    onsetStartGain: 0.08,
  });

  const overridden = resolveLiveOutputBusConfig(true, {
    gain: 1.75,
    onsetRampSec: 0.06,
  });
  assert.deepEqual(overridden, {
    gain: 1.75,
    limiterThresholdDb: -1.5,
    limiterRatio: 6,
    onsetRampSec: 0.06,
    onsetStartGain: 0.08,
  });

  // Zero onsetRampSec is preserved cleanly (disables onset ramp)
  const zeroRamp = resolveLiveOutputBusConfig(false, { onsetRampSec: 0 });
  assert.equal(zeroRamp.gain, DEFAULT_LIVE_SPEECH_GAIN);
  assert.equal(zeroRamp.onsetRampSec, 0);
});

test('resolveLiveOutputBusConfig rejects non-positive/non-finite gain and negative/non-finite ramp overrides', () => {
  for (const gain of [0, -0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const cfg = resolveLiveOutputBusConfig(true, { gain, onsetRampSec: 0.5 });
    assert.equal(
      cfg.gain,
      FULL_DUPLEX_LIVE_SPEECH_GAIN,
      `Expected default full-duplex gain for ${String(gain)}`
    );
    assert.equal(cfg.onsetRampSec, 0.5);
  }

  for (const onsetRampSec of [
    -0.01,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]) {
    const cfg = resolveLiveOutputBusConfig(false, { gain: 2, onsetRampSec });
    assert.equal(cfg.gain, 2);
    assert.equal(
      cfg.onsetRampSec,
      TTS_ONSET_RAMP_SEC,
      `Expected default ramp for ${String(onsetRampSec)}`
    );
  }

  // Negative zero ramp passes the >= 0 guard and is preserved as -0
  const negativeZeroRamp = resolveLiveOutputBusConfig(false, { onsetRampSec: -0 });
  assert.equal(Object.is(negativeZeroRamp.onsetRampSec, -0), true);
  // Overrides object with explicit undefined falls back to base
  const undefinedOverrides = resolveLiveOutputBusConfig(true, {
    gain: undefined,
    onsetRampSec: undefined,
  });
  assert.equal(undefinedOverrides.gain, FULL_DUPLEX_LIVE_SPEECH_GAIN);
  assert.equal(undefinedOverrides.onsetRampSec, TTS_ONSET_RAMP_SEC);
});

test('computeSpeechPlaybackGain applies the 64-active-sample gate and ignores NaN while rejecting infinite RMS', () => {
  // 63 active samples is below the gate even when very quiet
  const belowGate = new Float32Array(63).fill(0.011);
  assert.equal(computeSpeechPlaybackGain(belowGate), 1);

  // 64 active samples opens the gate and clamps to maxGain (default 2.85)
  const atGate = new Float32Array(64).fill(0.011);
  assert.equal(computeSpeechPlaybackGain(atGate), 2.85);

  // 63 active samples + 1 sample at exactly 0.01 still stays closed (strict > 0.01)
  const nearGate = new Float32Array(64).fill(0.011);
  nearGate[63] = 0.01;
  assert.equal(computeSpeechPlaybackGain(nearGate), 1);

  // Exactly 0.0100001 counts as active
  const justAbove = new Float32Array(64).fill(0.0100001);
  assert.equal(computeSpeechPlaybackGain(justAbove), 2.85);

  // NaN samples are skipped (do not count as active) and do not poison finite RMS
  const withNaN = new Float32Array(64).fill(0.011);
  withNaN[10] = Number.NaN;
  assert.equal(computeSpeechPlaybackGain(withNaN), 1);
  const withNaNPlusActive = new Float32Array(65).fill(0.011);
  withNaNPlusActive[64] = Number.NaN;
  assert.equal(computeSpeechPlaybackGain(withNaNPlusActive), 2.85);

  // Any Infinity active sample makes activeRms non-finite -> unity fail-safe
  const withInfinity = new Float32Array(64).fill(0.011);
  withInfinity[0] = Number.POSITIVE_INFINITY;
  assert.equal(computeSpeechPlaybackGain(withInfinity), 1);
  const withNegativeInfinity = new Float32Array(64).fill(0.011);
  withNegativeInfinity[0] = Number.NEGATIVE_INFINITY;
  assert.equal(computeSpeechPlaybackGain(withNegativeInfinity), 1);
  const allNaN = new Float32Array(64).fill(Number.NaN);
  assert.equal(computeSpeechPlaybackGain(allNaN), 1);

  // Custom bounds and targetActiveRms: minGain wins when minGain > maxGain
  const custom = computeSpeechPlaybackGain(new Float32Array(64).fill(0.2), {
    targetActiveRms: 0.4,
    minGain: 0.5,
    maxGain: 1.5,
  });
  assert.equal(custom, 1.5);
  const invertedBounds = computeSpeechPlaybackGain(
    new Float32Array(64).fill(0.2),
    { minGain: 3, maxGain: 2 }
  );
  assert.equal(invertedBounds, 3);

  // Empty input always returns unity
  assert.equal(computeSpeechPlaybackGain(new Float32Array(0)), 1);
});

test('computePcm16Base64Rms handles odd-byte, sub-sample, whitespace, and corrupt payloads safely', () => {
  // 1 raw byte -> 0 complete samples -> 0
  assert.equal(computePcm16Base64Rms(Buffer.from([0x7f]).toString('base64')), 0);
  // 2 raw bytes with odd total base64 length? 3 bytes -> floor(3/2)=1 sample from first 2 bytes
  const threeBytes = Buffer.from([0x00, 0x40, 0x7f]); // int16LE 0x4000 = 16384 -> 0.5
  assert.equal(computePcm16Base64Rms(threeBytes.toString('base64')), 0.5);
  // 5 bytes -> 2 samples; trailing byte ignored
  const fiveBytes = Buffer.from([0x00, 0x40, 0x00, 0x40, 0xff]);
  assert.equal(computePcm16Base64Rms(fiveBytes.toString('base64')), 0.5);
  // Whitespace-only / empty / invalid base64 -> 0
  assert.equal(computePcm16Base64Rms('   '), 0);
  assert.equal(computePcm16Base64Rms('===='), 0);
  assert.equal(computePcm16Base64Rms('A'), 0);
  // Valid one-byte decode (zero sample) -> sampleCount 0 -> 0
  assert.equal(computePcm16Base64Rms('AA=='), 0);
});
