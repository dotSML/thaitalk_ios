import { decodeBase64ToBytes } from './audioCodec.ts';

/**
 * Returns true when a Web Audio AudioContext is in a paused/interrupted state
 * (including iOS Safari's non-standard `'interrupted'` state after mic or route transitions).
 */
export function shouldResumeAudioContextState(
  state: string | undefined | null
): boolean {
  return state === 'suspended' || state === 'interrupted';
}

/**
 * Computes root-mean-square amplitude (0..1) from a base64-encoded
 * 16-bit little-endian mono PCM chunk.
 */
export function computePcm16Base64Rms(base64: string): number {
  if (!base64) return 0;
  const bytes = decodeBase64ToBytes(base64);

  const sampleCount = Math.floor(bytes.byteLength / 2);
  if (sampleCount === 0) return 0;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = view.getInt16(i * 2, true) / 32768;
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
}

/**
 * In Auto Live mode with voice output active, our NO_INTERRUPTION session uses an
 * explicit UI button ("Reply Now") for interrupting speech. Upstream `interrupted`
 * events arriving while translation audio is playing are caused by stray hardware
 * mic/AEC frames in flight right as playback starts and must not cut off speech.
 */
export function shouldIgnoreUpstreamLiveInterruption(params: {
  turnMode: 'auto' | 'manual';
  activeSourcesCount: number;
  voiceOutputMuted: boolean;
  finishingTurn: boolean;
}): boolean {
  if (params.finishingTurn || params.voiceOutputMuted) {
    return false;
  }
  return params.turnMode === 'auto' && params.activeSourcesCount > 0;
}

// Keep live speaker bus linear enough for browser hardware AEC to cancel echo cleanly
// (driving >2x into the -3dB limiter introduces nonlinear distortion that leaks back into the mic).
export const DEFAULT_LIVE_SPEECH_GAIN = 1.35;
export const DEFAULT_LIMITER_THRESHOLD_DB = -3;
export const DEFAULT_LIMITER_RATIO = 12;

export const FULL_DUPLEX_LIVE_SPEECH_GAIN = 1.1;
export const FULL_DUPLEX_LIMITER_THRESHOLD_DB = -1.5;
export const FULL_DUPLEX_LIMITER_RATIO = 6;
export const TTS_ONSET_RAMP_SEC = 0.2;
export const TTS_ONSET_START_GAIN = 0.08;

export interface LiveOutputBusConfig {
  gain: number;
  limiterThresholdDb: number;
  limiterRatio: number;
  onsetRampSec: number;
  onsetStartGain: number;
}

export interface LiveOutputBusOverrides {
  gain?: number;
  onsetRampSec?: number;
}

function buildDefaultLiveOutputBusConfig(
  isFullDuplex: boolean
): LiveOutputBusConfig {
  return {
    gain: isFullDuplex
      ? FULL_DUPLEX_LIVE_SPEECH_GAIN
      : DEFAULT_LIVE_SPEECH_GAIN,
    limiterThresholdDb: isFullDuplex
      ? FULL_DUPLEX_LIMITER_THRESHOLD_DB
      : DEFAULT_LIMITER_THRESHOLD_DB,
    limiterRatio: isFullDuplex
      ? FULL_DUPLEX_LIMITER_RATIO
      : DEFAULT_LIMITER_RATIO,
    onsetRampSec: TTS_ONSET_RAMP_SEC,
    onsetStartGain: TTS_ONSET_START_GAIN,
  };
}

/**
 * Resolves speaker output bus gain, soft-limiter headroom, and opening TTS volume ramp
 * so full-duplex sessions stay linear for hardware AEC convergence without clipping peaks.
 */
export function resolveLiveOutputBusConfig(
  isFullDuplex: boolean,
  overrides?: LiveOutputBusOverrides
): LiveOutputBusConfig {
  const base = buildDefaultLiveOutputBusConfig(isFullDuplex);

  const gain =
    typeof overrides?.gain === 'number' &&
    Number.isFinite(overrides.gain) &&
    overrides.gain > 0
      ? overrides.gain
      : base.gain;

  const onsetRampSec =
    typeof overrides?.onsetRampSec === 'number' &&
    Number.isFinite(overrides.onsetRampSec) &&
    overrides.onsetRampSec >= 0
      ? overrides.onsetRampSec
      : base.onsetRampSec;

  return {
    ...base,
    gain,
    onsetRampSec,
  };
}

const DEFAULT_SPEECH_PLAYBACK_TARGET_RMS = 0.34;
const DEFAULT_SPEECH_PLAYBACK_MIN_GAIN = 1.25;
const DEFAULT_SPEECH_PLAYBACK_MAX_GAIN = 2.85;
const SPEECH_PLAYBACK_ACTIVE_SAMPLE_THRESHOLD = 0.01;
const SPEECH_PLAYBACK_MIN_ACTIVE_SAMPLES = 64;
const SPEECH_PLAYBACK_MIN_ACTIVE_RMS = 0.005;

/**
 * Computes an adaptive gain multiplier for a decoded speech buffer so quieter TTS voices
 * (e.g. -18 dBFS) match louder voices (~-9.4 dBFS) on phone speakers without amplifying silence.
 * Intended to feed a soft-limiting DynamicsCompressorNode so transient peaks never clip.
 */
export function computeSpeechPlaybackGain(
  samples: Float32Array,
  options?: {
    targetActiveRms?: number;
    minGain?: number;
    maxGain?: number;
  }
): number {
  if (!samples.length) return 1;
  const targetActiveRms =
    options?.targetActiveRms ?? DEFAULT_SPEECH_PLAYBACK_TARGET_RMS;
  const minGain = options?.minGain ?? DEFAULT_SPEECH_PLAYBACK_MIN_GAIN;
  const maxGain = options?.maxGain ?? DEFAULT_SPEECH_PLAYBACK_MAX_GAIN;

  let activeSumSq = 0;
  let activeCount = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i] ?? 0;
    if (Math.abs(s) > SPEECH_PLAYBACK_ACTIVE_SAMPLE_THRESHOLD) {
      activeSumSq += s * s;
      activeCount += 1;
    }
  }

  if (activeCount < SPEECH_PLAYBACK_MIN_ACTIVE_SAMPLES) return 1;

  const activeRms = Math.sqrt(activeSumSq / activeCount);
  if (!Number.isFinite(activeRms) || activeRms <= SPEECH_PLAYBACK_MIN_ACTIVE_RMS) {
    return 1;
  }

  const rawGain = targetActiveRms / activeRms;
  return Math.max(minGain, Math.min(maxGain, rawGain));
}
