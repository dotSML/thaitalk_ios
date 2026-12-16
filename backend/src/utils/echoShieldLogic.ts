export const ECHO_DECAY_MIN_MS = 360;
export const ECHO_DECAY_MAX_MS = 920;
export const ECHO_DECAY_QUIET_FRAMES_REQUIRED = 3;
export const ECHO_DECAY_QUIET_MS = 60;
export const PLAYBACK_HARDWARE_TAIL_MIN_MS = 120;
export const PLAYBACK_HARDWARE_TAIL_BT_MIN_MS = 260;

export interface FullDuplexSessionOptions {
  aecStatus?: 'on' | 'off' | 'unknown';
  runtimeEchoLeak?: boolean;
  duplexMode?: 'auto' | 'full-duplex' | 'half-duplex';
}

export interface AdaptiveEchoShieldConfig {
  decayMinMs?: number;
  decayMaxMs?: number;
}

export interface PlaybackHardwareTailOptions {
  isBluetooth?: boolean;
}

export interface EchoShieldInput {
  now: number;
  turnMode: 'auto' | 'manual';
  voiceOutputMuted: boolean;
  modelResponding: boolean;
  modelRespondingAt: number;
  activeLiveSourcesCount: number;
  isExternalPlaybackActive: boolean;
  playbackEndedAt: number;
  forcedHoldUntil: number;
  frameRms: number;
  noiseFloor: number;
  /** Frame duration in ms (defaults to 20 ms so 60 ms quiet settle time works consistently across worklet/ScriptProcessor). */
  frameDurationMs?: number;
  /**
   * Full-duplex Auto Live (Soniox bridge): the server recognises and drops leaked
   * translation echo, so the mic stays open during live translation playback and only
   * local external playback (manual replay / TTS) is still shielded.
   */
  fullDuplex?: boolean;
  /** End time of local external playback only (used instead of `playbackEndedAt` in full duplex). */
  externalPlaybackEndedAt?: number;
}

export interface EchoShieldDecision {
  shielded: boolean;
  reason: 'active-playback' | 'decay-tail' | 'open';
  justReopened: boolean;
}

/**
 * Full-duplex Auto Live is available on Soniox-backed hands-free sessions, where the
 * server splits overlapping speakers by language and filters leaked translation echo.
 * Automatically falls back to half-duplex shielding when hardware AEC is confirmed off
 * or runtime echo-leak detection triggers.
 */
export function isFullDuplexLiveSession(
  turnMode: 'auto' | 'manual',
  sessionModel: string,
  options?: FullDuplexSessionOptions
): boolean {
  if (options?.duplexMode === 'half-duplex') {
    return false;
  }
  if (options?.duplexMode === 'full-duplex') {
    return turnMode === 'auto';
  }
  if (options?.aecStatus === 'off' || options?.runtimeEchoLeak === true) {
    return false;
  }
  return turnMode === 'auto' && sessionModel.startsWith('soniox-');
}

/**
 * Computes root-mean-square amplitude of a Float32 audio frame.
 */
export function computeFrameRms(samples: Float32Array): number {
  if (!samples.length) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] ?? 0;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / samples.length);
}

/**
 * Estimates remaining OS/DAC/Bluetooth speaker pipeline latency after Web Audio's
 * `AudioBufferSourceNode.onended` fires, ensuring the echo shield never starts counting
 * down before sound physically finishes leaving the phone speaker.
 *
 * Supports both `(baseLatencySec, outputLatencySec, options?)` and
 * `(outputLatencySec, options?)`. When `options?.isBluetooth` is true and reported
 * output latency is 0/unreported, raises the fallback floor to 260 ms.
 */
export function computePlaybackHardwareTailMs(
  baseLatencySec?: number,
  outputLatencySec?: number,
  options?: PlaybackHardwareTailOptions
): number;
export function computePlaybackHardwareTailMs(
  outputLatencySec?: number,
  options?: PlaybackHardwareTailOptions
): number;
export function computePlaybackHardwareTailMs(
  baseOrOutputLatencySec?: number,
  outputLatencyOrOptions?: number | PlaybackHardwareTailOptions,
  maybeOptions?: PlaybackHardwareTailOptions
): number {
  const isTwoArgWithOptions =
    typeof outputLatencyOrOptions === 'object' &&
    outputLatencyOrOptions !== null;
  const options = isTwoArgWithOptions ? outputLatencyOrOptions : maybeOptions;
  const baseLatencySec = isTwoArgWithOptions ? 0 : baseOrOutputLatencySec;
  const outputLatencySec = isTwoArgWithOptions
    ? baseOrOutputLatencySec
    : outputLatencyOrOptions;

  const base =
    typeof baseLatencySec === 'number' &&
    Number.isFinite(baseLatencySec) &&
    baseLatencySec > 0
      ? baseLatencySec
      : 0;
  const output =
    typeof outputLatencySec === 'number' &&
    Number.isFinite(outputLatencySec) &&
    outputLatencySec > 0
      ? outputLatencySec
      : 0;
  const reportedMs = Math.round((base + output) * 1000);
  const minFloorMs =
    options?.isBluetooth && output <= 0
      ? PLAYBACK_HARDWARE_TAIL_BT_MIN_MS
      : PLAYBACK_HARDWARE_TAIL_MIN_MS;
  return Math.min(480, Math.max(minFloorMs, reportedMs));
}

/**
 * Adaptive post-playback acoustic echo shield for hands-free Auto Live.
 *
 * - Keeps the microphone completely shielded while model audio or external TTS
 *   playback is active (skipping shielding in Text-Only mode when no speaker plays).
 * - After playback finishes leaving the speaker hardware, enforces a 360ms minimum
 *   room-reverb floor, then watches mic RMS until room acoustics settle near the
 *   ambient noise floor for 60ms continuously up to a 920ms cap for loud speakers.
 */
export class AdaptiveEchoShield {
  private quietMsAfterPlayback = 0;
  private wasShielded = false;
  private clearedPlaybackEndedAt = 0;
  private decayMinMs = ECHO_DECAY_MIN_MS;
  private decayMaxMs = ECHO_DECAY_MAX_MS;

  constructor(initialConfig?: AdaptiveEchoShieldConfig) {
    if (initialConfig) {
      this.updateConfig(initialConfig);
    }
  }

  updateConfig(config?: AdaptiveEchoShieldConfig): void {
    const rawMin = config?.decayMinMs;
    const rawMax = config?.decayMaxMs;
    const hasMin =
      typeof rawMin === 'number' && Number.isFinite(rawMin) && rawMin >= 0;
    const hasMax =
      typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 0;

    let nextMin = hasMin ? rawMin : ECHO_DECAY_MIN_MS;
    let nextMax = hasMax ? rawMax : ECHO_DECAY_MAX_MS;

    if (nextMax < nextMin) {
      if (hasMax && !hasMin) {
        nextMin = nextMax;
      } else {
        nextMax = nextMin;
      }
    }

    this.decayMinMs = nextMin;
    this.decayMaxMs = nextMax;
  }

  reset(): void {
    this.quietMsAfterPlayback = 0;
    this.wasShielded = false;
    this.clearedPlaybackEndedAt = 0;
  }

  evaluate(input: EchoShieldInput): EchoShieldDecision {
    const {
      now,
      turnMode,
      voiceOutputMuted,
      modelResponding,
      modelRespondingAt,
      activeLiveSourcesCount,
      isExternalPlaybackActive,
      forcedHoldUntil,
      frameRms,
      noiseFloor,
      frameDurationMs,
      fullDuplex = false,
      externalPlaybackEndedAt = 0,
    } = input;
    const safeFrameDurationMs =
      typeof frameDurationMs === 'number' &&
      Number.isFinite(frameDurationMs) &&
      frameDurationMs > 0
        ? frameDurationMs
        : 20;
    const playbackEndedAt = fullDuplex ? externalPlaybackEndedAt : input.playbackEndedAt;

    // Manual tap-to-speak is explicitly user-initiated (playback is already stopped on tap),
    // so never discard the user's opening words behind Auto Live's post-playback decay tail.
    if (turnMode === 'manual') {
      this.quietMsAfterPlayback = 0;
      this.wasShielded = false;
      return { shielded: false, reason: 'open', justReopened: false };
    }

    // 1. Active speaker output check (skip Gemini modelResponding shield in Text-Only mode).
    // Bound pre-audio latch to 4s so a stalled audio turn cannot wedge the mic; once Web Audio
    // sources are playing, `activeLiveSourcesCount > 0` below keeps playback shielded directly.
    const modelRespondingStillActive =
      !fullDuplex &&
      !voiceOutputMuted &&
      modelResponding &&
      now - modelRespondingAt < 4000;

    const hasActivePlayback =
      modelRespondingStillActive ||
      (!fullDuplex && activeLiveSourcesCount > 0) ||
      isExternalPlaybackActive;

    if (hasActivePlayback) {
      this.quietMsAfterPlayback = 0;
      this.wasShielded = true;
      return { shielded: true, reason: 'active-playback', justReopened: false };
    }

    // 2. Explicit short hold (e.g. after tapping Reply Now / interrupted)
    if (now < forcedHoldUntil) {
      this.quietMsAfterPlayback = 0;
      this.wasShielded = true;
      return { shielded: true, reason: 'decay-tail', justReopened: false };
    }

    // 3. Adaptive post-playback room-decay tail (360ms min floor -> 920ms hard cap)
    if (
      playbackEndedAt > 0 &&
      playbackEndedAt !== this.clearedPlaybackEndedAt
    ) {
      const elapsed = now - playbackEndedAt;
      if (elapsed < this.decayMinMs) {
        this.quietMsAfterPlayback = 0;
        this.wasShielded = true;
        return { shielded: true, reason: 'decay-tail', justReopened: false };
      }

      if (elapsed < this.decayMaxMs) {
        const settledThreshold = Math.max(noiseFloor * 1.65, 0.01);
        if (frameRms <= settledThreshold) {
          this.quietMsAfterPlayback += safeFrameDurationMs;
        } else {
          this.quietMsAfterPlayback = 0;
        }

        if (this.quietMsAfterPlayback < ECHO_DECAY_QUIET_MS) {
          this.wasShielded = true;
          return { shielded: true, reason: 'decay-tail', justReopened: false };
        }
      }

      // Either acoustics settled cleanly or hard 920ms cap was reached
      this.clearedPlaybackEndedAt = playbackEndedAt;
      this.quietMsAfterPlayback = 0;
    }

    const justReopened = this.wasShielded;
    this.wasShielded = false;
    return { shielded: false, reason: 'open', justReopened };
  }
}
