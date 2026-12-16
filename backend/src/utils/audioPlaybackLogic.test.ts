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

test('shouldIgnoreUpstreamLiveInterruption protects active Auto Live voice output from echo-induced cutoffs', () => {
  assert.equal(
    shouldIgnoreUpstreamLiveInterruption({
      turnMode: 'auto',
      activeSourcesCount: 2,
      voiceOutputMuted: false,
      finishingTurn: false,
    }),
    true
  );

  // Never ignores when silent, muted, manual mode, or finishing turn
  assert.equal(
    shouldIgnoreUpstreamLiveInterruption({
      turnMode: 'auto',
      activeSourcesCount: 0,
      voiceOutputMuted: false,
      finishingTurn: false,
    }),
    false
  );
  assert.equal(
    shouldIgnoreUpstreamLiveInterruption({
      turnMode: 'auto',
      activeSourcesCount: 2,
      voiceOutputMuted: true,
      finishingTurn: false,
    }),
    false
  );
  assert.equal(
    shouldIgnoreUpstreamLiveInterruption({
      turnMode: 'manual',
      activeSourcesCount: 2,
      voiceOutputMuted: false,
      finishingTurn: false,
    }),
    false
  );
  assert.equal(
    shouldIgnoreUpstreamLiveInterruption({
      turnMode: 'auto',
      activeSourcesCount: 2,
      voiceOutputMuted: false,
      finishingTurn: true,
    }),
    false
  );
  // Corrupt base64 returns 0 safely instead of throwing
  assert.equal(computePcm16Base64Rms('!!!invalid!!!'), 0);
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
