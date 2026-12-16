export const NOISE_FLOOR_MIN_AGC_OFF = 0.0002;
export const NOISE_FLOOR_WINDOW_MS = 4_000;
export const STATIONARY_NOISE_REJECT_MS = 600;

export interface AdaptiveFilterParams {
  /** Normalized background noise intensity from 0 (quiet room) to 1 (loud café/street). */
  ambientIntensity: number;
  highPassHz: number;
  presenceFreqHz: number;
  presenceGainDb: number;
  lowPassHz: number;
  compressorThresholdDb: number;
  compressorRatio: number;
  expanderRatio: number;
  minGateFloorGain: number;
  snrTriggerMultiplier: number;
  minSpeechRms: number;
  hangoverMs: number;
  targetSpeechRms: number;
  maxAutoGain: number;
}

export interface ProcessedFrameResult {
  samples: Float32Array;
  rms: number;
  peak: number;
  clippedSamples: number;
  snrDb: number;
  noiseFloor: number;
  ambientIntensity: number;
  isNoisyEnvironment: boolean;
  isSpeech: boolean;
  isRawSpeech?: boolean;
  isRejectedNoise?: boolean;
  uiLevel: number;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Continuously computes optimal DSP & Web Audio filter parameters purely from the
 * real-time measured ambient noise floor — zero manual mode selection required.
 *
 * - Quiet room (noiseFloor <= 0.0035 -> intensity 0.0): gentle expansion, low 80Hz rumble cut,
 *   high speech sensitivity so soft whispers and Thai sentence-final particles stay crystal clear.
 * - Loud café/street (noiseFloor >= 0.0135 -> intensity 1.0): tighter 120Hz rumble cut,
 *   stronger 2.75kHz vocal presence lift, aggressive downward noise expansion, and elevated
 *   SNR trigger so background chatter and clinking dishes never trigger false turns.
 */
export function computeAdaptiveFilterParams(
  noiseFloor: number
): AdaptiveFilterParams {
  const safeFloor = Number.isFinite(noiseFloor) ? Math.max(0, noiseFloor) : 0.004;
  const ambientIntensity = Math.max(
    0,
    Math.min(1, (safeFloor - 0.0035) / (0.0135 - 0.0035))
  );

  return {
    ambientIntensity,
    highPassHz: lerp(80, 120, ambientIntensity),
    presenceFreqHz: lerp(2600, 2780, ambientIntensity),
    presenceGainDb: lerp(2.4, 3.9, ambientIntensity),
    lowPassHz: lerp(7600, 7150, ambientIntensity),
    compressorThresholdDb: lerp(-26, -23.5, ambientIntensity),
    compressorRatio: lerp(2.6, 3.6, ambientIntensity),
    expanderRatio: lerp(1.9, 3.5, ambientIntensity),
    minGateFloorGain: lerp(0.24, 0.075, ambientIntensity),
    snrTriggerMultiplier: lerp(2.05, 2.85, ambientIntensity),
    minSpeechRms: lerp(0.009, 0.0145, ambientIntensity),
    hangoverMs: lerp(420, 480, ambientIntensity),
    targetSpeechRms: lerp(0.102, 0.116, ambientIntensity),
    maxAutoGain: lerp(2.15, 2.38, ambientIntensity),
  };
}

/**
 * Computes root-mean-square energy, peak magnitude, and zero-crossing rate for a mono audio frame.
 */
export function analyzeFrameMetrics(samples: Float32Array): {
  rms: number;
  peak: number;
  zcr: number;
} {
  const len = samples.length;
  if (len === 0) {
    return { rms: 0, peak: 0, zcr: 0 };
  }

  let sumSq = 0;
  let peak = 0;
  let crossings = 0;
  let prev = samples[0] ?? 0;

  for (let i = 0; i < len; i++) {
    const s = samples[i] ?? 0;
    const abs = s < 0 ? -s : s;
    if (abs > peak) peak = abs;
    sumSq += s * s;
    if (i > 0 && ((s >= 0 && prev < 0) || (s < 0 && prev >= 0))) {
      crossings += 1;
    }
    prev = s;
  }

  return {
    rms: Math.sqrt(sumSq / len),
    peak,
    zcr: len > 1 ? crossings / (len - 1) : 0,
  };
}

/**
 * Soft-knee limiter that prevents digital clipping above +/-0.85 while preserving
 * natural speech waveform harmonics.
 */
export function softLimitSample(x: number): number {
  if (x > 0.85) {
    return 0.85 + 0.15 * Math.tanh((x - 0.85) / 0.15);
  }
  if (x < -0.85) {
    return -0.85 + 0.15 * Math.tanh((x + 0.85) / 0.15);
  }
  return x;
}

/**
 * Fully automatic background speech conditioning & self-adapting noise processor:
 * 1. First-order high-pass DC-offset blocker (eliminates mic DC drift without startup pop).
 * 2. Transient click/pop clamp (suppresses silverware/table tap spikes when idle).
 * 3. Asymmetric adaptive ambient noise-floor tracker that continuously characterizes the room
 *    from quiet bedroom to noisy restaurant with zero user configuration.
 * 4. Energy + Zero-Crossing-Rate (ZCR) Voice Activity Detector with adaptive 420-480ms hangover
 *    so soft Thai sentence-final particles (นะ, ค่ะ, ครับ) and Estonian endings are never clipped.
 * 5. Self-adapting downward noise expander + smooth auto-gain speech leveler so both nearby
 *    and across-the-table speakers come through clearly.
 */
export class AudioSpeechProcessor {
  private noiseFloor = 0.005;
  private smoothedGain = 1;
  private autoGain = 1.15;
  private hangoverRemainingMs = 0;
  private dcPrevX = 0;
  private dcPrevY = 0;
  private dcInitialized = false;
  private speechFrameCount = 0;
  private noisyEnvironment = false;
  private stationaryNoiseMs = 0;
  private prevFrameRms = 0;
  private noiseFloorWindow: Array<{ rms: number; durationMs: number }> = [];
  private noiseFloorWindowMs = 0;

  constructor(initialNoiseFloor = 0.005) {
    if (Number.isFinite(initialNoiseFloor) && initialNoiseFloor > 0) {
      this.noiseFloor = Math.max(
        NOISE_FLOOR_MIN_AGC_OFF,
        Math.min(0.04, initialNoiseFloor)
      );
      this.noisyEnvironment =
        computeAdaptiveFilterParams(this.noiseFloor).ambientIntensity >= 0.45;
    }
  }

  getNoiseFloor(): number {
    return this.noiseFloor;
  }

  getAmbientIntensity(): number {
    return computeAdaptiveFilterParams(this.noiseFloor).ambientIntensity;
  }

  isNoisyEnvironment(): boolean {
    return this.noisyEnvironment;
  }

  getSpeechFrameCount(): number {
    return this.speechFrameCount;
  }

  resetSpeechHangover(): void {
    this.hangoverRemainingMs = 0;
  }

  reset(seedNoiseFloor?: number): void {
    this.noiseFloor =
      typeof seedNoiseFloor === 'number' && Number.isFinite(seedNoiseFloor)
        ? Math.max(NOISE_FLOOR_MIN_AGC_OFF, Math.min(0.04, seedNoiseFloor))
        : 0.005;
    this.smoothedGain = 1;
    this.autoGain = 1.15;
    this.hangoverRemainingMs = 0;
    this.dcPrevX = 0;
    this.dcPrevY = 0;
    this.dcInitialized = false;
    this.speechFrameCount = 0;
    this.stationaryNoiseMs = 0;
    this.prevFrameRms = 0;
    this.noiseFloorWindow = [];
    this.noiseFloorWindowMs = 0;
    this.noisyEnvironment =
      computeAdaptiveFilterParams(this.noiseFloor).ambientIntensity >= 0.45;
  }

  private pushNoiseFloorSample(rms: number, durationMs: number): void {
    this.noiseFloorWindow.push({ rms, durationMs });
    this.noiseFloorWindowMs += durationMs;
    while (
      this.noiseFloorWindow.length > 1 &&
      this.noiseFloorWindowMs > NOISE_FLOOR_WINDOW_MS
    ) {
      const oldest = this.noiseFloorWindow.shift();
      if (!oldest) break;
      this.noiseFloorWindowMs = Math.max(
        0,
        this.noiseFloorWindowMs - oldest.durationMs
      );
    }
  }

  private computeWindowFloorPercentile(percentile = 0.1): number | null {
    if (this.noiseFloorWindow.length === 0 || this.noiseFloorWindowMs <= 0) {
      return null;
    }
    const sorted = this.noiseFloorWindow.slice().sort((a, b) => a.rms - b.rms);
    const targetMs = this.noiseFloorWindowMs * percentile;
    let accumMs = 0;
    for (let i = 0; i < sorted.length; i++) {
      const entry = sorted[i];
      if (!entry) continue;
      accumMs += entry.durationMs;
      if (accumMs >= targetMs) {
        return entry.rms;
      }
    }
    return sorted[sorted.length - 1]?.rms ?? null;
  }

  processFrame(
    input: Float32Array,
    sampleRate: number,
    options?: {
      freezeNoiseFloor?: boolean;
      meterOnly?: boolean;
      frameDurationMs?: number;
    }
  ): ProcessedFrameResult {
    const freezeNoiseFloor = Boolean(options?.freezeNoiseFloor);
    const meterOnly = Boolean(options?.meterOnly);
    const len = input.length;
    if (len === 0) {
      return {
        samples: input,
        rms: 0,
        peak: 0,
        clippedSamples: 0,
        snrDb: 0,
        noiseFloor: this.noiseFloor,
        ambientIntensity: this.getAmbientIntensity(),
        isNoisyEnvironment: this.noisyEnvironment,
        isSpeech: false,
        isRawSpeech: false,
        isRejectedNoise: false,
        uiLevel: 0,
      };
    }

    const safeRate =
      Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 16000;
    const derivedDurationMs = (len / safeRate) * 1000;
    const frameDurationMs =
      typeof options?.frameDurationMs === 'number' &&
      Number.isFinite(options.frameDurationMs) &&
      options.frameDurationMs > 0
        ? options.frameDurationMs
        : derivedDurationMs > 0
        ? derivedDurationMs
        : 20;

    // Step 1: DC-offset blocker (y[n] = x[n] - x[n-1] + R * y[n-1])
    // Seed prevX from the very first sample so opening a mic with static DC bias never creates a startup pop
    if (!this.dcInitialized) {
      this.dcPrevX = input[0] ?? 0;
      this.dcPrevY = 0;
      this.dcInitialized = true;
    }
    const dcCleaned = meterOnly ? null : new Float32Array(len);
    // Sample-rate-scaled DC-blocker pole (~13 Hz corner across 16 kHz / 44.1 kHz / 48 kHz)
    const pole = Math.exp((-2 * Math.PI * 13) / safeRate);
    let prevX = this.dcPrevX;
    let prevY = this.dcPrevY;
    let sumSq = 0;
    let peak = 0;
    let rawPeak = 0;
    let clippedSamples = 0;
    let crossings = 0;
    let prevMetricY = 0;
    for (let i = 0; i < len; i++) {
      const raw = input[i] ?? 0;
      const x = Number.isFinite(raw) ? raw : 0;
      const rawAbs = x < 0 ? -x : x;
      if (rawAbs > rawPeak) rawPeak = rawAbs;
      if (rawAbs >= 0.98) clippedSamples += 1;
      const y = x - prevX + pole * prevY;
      if (dcCleaned) {
        dcCleaned[i] = y;
      }
      const abs = y < 0 ? -y : y;
      if (abs > peak) peak = abs;
      sumSq += y * y;
      if (i > 0 && ((y >= 0 && prevMetricY < 0) || (y < 0 && prevMetricY >= 0))) {
        crossings += 1;
      }
      prevMetricY = y;
      prevX = x;
      prevY = y;
    }
    this.dcPrevX = prevX;
    this.dcPrevY = prevY;

    const rms = Math.sqrt(sumSq / len);
    const zcr = len > 1 ? crossings / (len - 1) : 0;
    const params = computeAdaptiveFilterParams(this.noiseFloor);

    // Normalize ZCR to 16 kHz equivalent so frequency-based thresholds work identically
    // at native browser capture rates (44.1 kHz / 48 kHz) and at 16 kHz.
    const zcrAt16k = zcr * (safeRate / 16000);

    // Reject ultra-brief impulsive clicks (crest factor > 9.5 with short impulse energy)
    // from falsely triggering VAD when hangover is not active
    const crestFactor = rms > 0.0001 ? peak / rms : 1;
    const isImpulsiveClick =
      this.hangoverRemainingMs <= 0 && crestFactor > 9.5 && rms < 0.045;

    // Detect sustained stationary ambient noise (café/AC/street hiss or engine drone):
    // steady RMS with low frame-to-frame modulation and below loud foreground speech.
    // Voiced human speech modulates rapidly across syllables; require >600ms of sustained
    // stationary low-modulation steady-state before rejecting high-ZCR broadband noise so
    // unvoiced whispered consonants never lock the gate shut.
    const rmsDeltaRatio =
      this.prevFrameRms > 0.0005
        ? Math.abs(rms - this.prevFrameRms) / Math.max(rms, this.prevFrameRms)
        : 1;
    const isSteadyBroadbandNoise =
      !freezeNoiseFloor && zcrAt16k > 0.32 && rms <= 0.055 && rmsDeltaRatio < 0.22;
    const isSteadyLowFreqDrone =
      !freezeNoiseFloor &&
      !isSteadyBroadbandNoise &&
      zcrAt16k < 0.03 &&
      rms <= 0.032 &&
      rmsDeltaRatio < 0.05;
    if (isSteadyBroadbandNoise) {
      this.stationaryNoiseMs = Math.min(3000, this.stationaryNoiseMs + frameDurationMs);
    } else if (isSteadyLowFreqDrone) {
      this.stationaryNoiseMs = Math.min(
        3000,
        this.stationaryNoiseMs + frameDurationMs * 0.3
      );
    } else {
      this.stationaryNoiseMs = 0;
    }
    this.prevFrameRms = rms;

    // Step 2: Detect voiced speech OR brief unvoiced consonant fricatives (s, sh, t, k, f)
    const baseTrigger = Math.max(
      params.minSpeechRms,
      this.noiseFloor * params.snrTriggerMultiplier
    );
    // Unvoiced consonants have moderate ZCR (0.10..0.44) and slightly lower RMS,
    // but do not remain stationary for >600ms like fan/café hiss
    const fricativeBoost =
      zcrAt16k >= 0.1 && zcrAt16k <= 0.44 && this.stationaryNoiseMs < 400
        ? 0.82
        : 1.0;
    const effectiveThreshold = baseTrigger * fricativeBoost;

    const isSustainedStationaryNoise =
      this.stationaryNoiseMs > STATIONARY_NOISE_REJECT_MS;
    const rawSpeechDetected =
      !isImpulsiveClick &&
      !isSustainedStationaryNoise &&
      rms >= effectiveThreshold;

    if (rawSpeechDetected) {
      this.hangoverRemainingMs = params.hangoverMs;
      this.speechFrameCount += 1;
    } else if (this.hangoverRemainingMs > 0) {
      this.hangoverRemainingMs = Math.max(
        0,
        this.hangoverRemainingMs - frameDurationMs
      );
    }

    const isSpeech = rawSpeechDetected || this.hangoverRemainingMs > 0;

    const rateScale = Math.min(2, Math.max(0.25, frameDurationMs / 40));

    // Step 3: Automatically track the room's ambient noise floor using a rolling 4 s
    // minimum-statistics (10th-percentile) window so intermittent quiet whispers never
    // drag the floor upward, while sustained stationary noise transitions (>600 ms)
    // still adapt responsively when moving into a loud café or street.
    if (!freezeNoiseFloor) {
      this.pushNoiseFloorSample(rms, frameDurationMs);

      if (isSustainedStationaryNoise) {
        // Responsive upward adaptation when moving from a quiet room into steady café/street noise
        const decay = Math.pow(0.84, rateScale);
        this.noiseFloor = decay * this.noiseFloor + (1 - decay) * rms;
        if (rms > this.noiseFloor * 1.15) {
          // Prune stale pre-transition quiet samples once steady stationary noise is confirmed
          this.noiseFloorWindow = [{ rms, durationMs: frameDurationMs }];
          this.noiseFloorWindowMs = frameDurationMs;
        }
      } else {
        const p10Floor = this.computeWindowFloorPercentile(0.1);
        const targetFloor = p10Floor !== null ? p10Floor : rms;

        if (rms < this.noiseFloor || targetFloor < this.noiseFloor) {
          // Fast downward adaptation when room quiets down (supports AGC-off down to 0.0002)
          const downTarget = Math.min(rms, targetFloor);
          const decay = Math.pow(0.82, rateScale);
          this.noiseFloor = decay * this.noiseFloor + (1 - decay) * downTarget;
        } else if (
          !rawSpeechDetected &&
          this.hangoverRemainingMs <= 0 &&
          this.noiseFloorWindowMs >= 800 &&
          targetFloor > this.noiseFloor
        ) {
          // Only nudge upward if the entire 10th-percentile baseline across the rolling window rose
          const decay = Math.pow(0.94, rateScale);
          this.noiseFloor = decay * this.noiseFloor + (1 - decay) * targetFloor;
        }
      }

      this.noiseFloor = Math.max(
        NOISE_FLOOR_MIN_AGC_OFF,
        Math.min(0.04, this.noiseFloor)
      );
    }

    const updatedParams = computeAdaptiveFilterParams(this.noiseFloor);

    // Hysteresis prevents rapid toggling between quiet and noisy states near the boundary
    if (!freezeNoiseFloor) {
      if (!this.noisyEnvironment && updatedParams.ambientIntensity >= 0.45) {
        this.noisyEnvironment = true;
      } else if (this.noisyEnvironment && updatedParams.ambientIntensity <= 0.25) {
        this.noisyEnvironment = false;
      }
    }

    // Step 4: Gentle Auto-Gain Leveler for active speech (helps across-the-table speakers)
    if (!freezeNoiseFloor && rawSpeechDetected && rms > 0.008) {
      const desiredGain = Math.max(
        0.9,
        Math.min(updatedParams.maxAutoGain, updatedParams.targetSpeechRms / rms)
      );
      const gainDecay = Math.pow(0.88, rateScale);
      this.autoGain = gainDecay * this.autoGain + (1 - gainDecay) * desiredGain;
    }

    let output: Float32Array = input;
    if (dcCleaned) {
      // Step 5: Self-Adapting Downward Expander (attenuates background noise between words/turns)
      let targetFrameGain: number;
      if (isSpeech) {
        targetFrameGain = this.autoGain;
      } else {
        const ratioToThreshold =
          effectiveThreshold > 0 ? Math.min(1, rms / effectiveThreshold) : 0;
        const expanded = Math.pow(
          ratioToThreshold,
          updatedParams.expanderRatio - 1
        );
        targetFrameGain = Math.max(
          updatedParams.minGateFloorGain,
          Math.min(1, expanded)
        );
      }

      // Per-sample gain interpolation avoids zipper/clicking artifacts on gate attack/release
      output = new Float32Array(len);
      const baseAlpha = targetFrameGain > this.smoothedGain ? 0.35 : 0.16;
      const attackAlpha = 1 - Math.pow(1 - baseAlpha, rateScale);
      const endGain =
        this.smoothedGain + attackAlpha * (targetFrameGain - this.smoothedGain);
      const gainStep = (endGain - this.smoothedGain) / len;
      let g = this.smoothedGain;

      for (let i = 0; i < len; i++) {
        g += gainStep;
        let sample = (dcCleaned[i] ?? 0) * g;
        if (isImpulsiveClick) {
          sample *= 0.2;
        }
        output[i] = softLimitSample(sample);
      }
      this.smoothedGain = endGain;
    }

    const snrAboveFloor = Math.max(0, rms - this.noiseFloor * 1.15);
    const uiLevel = isSpeech
      ? Math.min(
          1,
          Math.max(0.12, snrAboveFloor * 6.5 * Math.min(1.5, this.autoGain))
        )
      : 0;
    const reportedPeak = clippedSamples > 0 ? Math.max(peak, rawPeak) : peak;
    const snrDb = 20 * Math.log10((rms + 1e-6) / (this.noiseFloor + 1e-6));

    return {
      samples: output,
      rms,
      peak: reportedPeak,
      clippedSamples,
      snrDb,
      noiseFloor: this.noiseFloor,
      ambientIntensity: updatedParams.ambientIntensity,
      isNoisyEnvironment: this.noisyEnvironment,
      isSpeech,
      isRawSpeech: rawSpeechDetected,
      isRejectedNoise: isImpulsiveClick || isSustainedStationaryNoise,
      uiLevel,
    };
  }
}
