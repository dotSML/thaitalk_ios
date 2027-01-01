import Foundation

/// Tunable parameters for the VAD-gated, turn-aware slow upward leveler (T2.3).
public struct TurnAwareUpwardLevelerConfig: Sendable, Equatable {
    /// -28 dBFS target for soft far-side speech.
    public var targetRms: Double
    /// -27 dBFS unity threshold: near-field speech at or above this gets strictly 1.0x.
    public var unityRmsThreshold: Double
    /// +12.04 dB maximum upward boost.
    public var maxGainLinear: Double
    /// SNR bound: G_max <= snrCapMultiplier * rms / noiseFloor.
    public var snrCapMultiplier: Double
    /// ~-34 dBFS ceiling on lifted ambient noise.
    public var maxBoostedNoiseFloorRms: Double
    /// Update upward gain only when p_speech >= this threshold.
    public var speechUpdateMinProb: Double
    /// Freeze boost and relax slowly toward unity when p_speech is below this threshold.
    public var pauseRelaxBelowProb: Double
    /// Voiced pre-roll frames at or above this probability initialize turn gain.
    public var preRollVoicedMinProb: Double
    /// Non-speech gap qualifying a new turn onset.
    public var newTurnNonSpeechMinMs: Double
    /// Intra-turn downward step-down when a near talker interrupts.
    public var tauDownMs: Double
    /// Slow intra-turn upward drift preserving Estonian Q1/Q2/Q3 syllable contours.
    public var tauUpMs: Double
    /// Slow relaxation toward 1.0x during pauses (0 dB pause pumping).
    public var tauPauseRelaxMs: Double
    /// -1.0 dBFS peak safety ceiling on boosted frames.
    public var peakSafetyCeiling: Float
    /// Linear gain ramp length at frame start to prevent step clicks.
    public var crossfadeSamples: Int

    public init(
        targetRms: Double = 0.040,
        unityRmsThreshold: Double = 0.045,
        maxGainLinear: Double = 4.0,
        snrCapMultiplier: Double = 1.8,
        maxBoostedNoiseFloorRms: Double = 0.020,
        speechUpdateMinProb: Double = 0.55,
        pauseRelaxBelowProb: Double = 0.35,
        preRollVoicedMinProb: Double = 0.35,
        newTurnNonSpeechMinMs: Double = 250.0,
        tauDownMs: Double = 150.0,
        tauUpMs: Double = 1_000.0,
        tauPauseRelaxMs: Double = 2_500.0,
        peakSafetyCeiling: Float = 0.89125,
        crossfadeSamples: Int = 64
    ) {
        self.targetRms = targetRms
        self.unityRmsThreshold = unityRmsThreshold
        self.maxGainLinear = maxGainLinear
        self.snrCapMultiplier = snrCapMultiplier
        self.maxBoostedNoiseFloorRms = maxBoostedNoiseFloorRms
        self.speechUpdateMinProb = speechUpdateMinProb
        self.pauseRelaxBelowProb = pauseRelaxBelowProb
        self.preRollVoicedMinProb = preRollVoicedMinProb
        self.newTurnNonSpeechMinMs = newTurnNonSpeechMinMs
        self.tauDownMs = tauDownMs
        self.tauUpMs = tauUpMs
        self.tauPauseRelaxMs = tauPauseRelaxMs
        self.peakSafetyCeiling = peakSafetyCeiling
        self.crossfadeSamples = crossfadeSamples
    }
}

/// One frame observation consumed by the leveler.
public struct LevelerFrameObservation: Sendable, Equatable {
    /// Caller passes `medRms` from the sub-frame impulse meter.
    public let rms: Double
    public let sileroSpeechProb: Double
    public let noiseFloor: Double
    public let isImpulseClamped: Bool

    public init(
        rms: Double,
        sileroSpeechProb: Double,
        noiseFloor: Double,
        isImpulseClamped: Bool = false
    ) {
        self.rms = rms
        self.sileroSpeechProb = sileroSpeechProb
        self.noiseFloor = noiseFloor
        self.isImpulseClamped = isImpulseClamped
    }
}

/// VAD-gated, turn-aware slow upward leveler obeying the four ASR-safety rules:
/// unity gain on near-field speech, speech-gated SNR-bounded boost, pre-roll turn
/// initialization, and slow intra-turn ballistics with frozen pause hold.
public struct TurnAwareUpwardLeveler: Sendable {
    public var config: TurnAwareUpwardLevelerConfig
    public var currentGainLinear: Double
    public private(set) var previousAppliedGain: Double
    public var continuousNonSpeechMs: Double

    public var currentGainDb: Double {
        guard currentGainLinear > 0, currentGainLinear.isFinite else { return 0.0 }
        return 20.0 * log10(currentGainLinear)
    }

    public init(config: TurnAwareUpwardLevelerConfig = TurnAwareUpwardLevelerConfig()) {
        self.config = config
        self.currentGainLinear = 1.0
        self.previousAppliedGain = 1.0
        self.continuousNonSpeechMs = 0.0
    }

    public mutating func reset() {
        currentGainLinear = 1.0
        previousAppliedGain = 1.0
        continuousNonSpeechMs = 0.0
    }

    /// Bounds a desired upward gain by the unity threshold, max boost, local SNR
    /// ceiling, and absolute lifted-noise ceiling. Never returns below 1.0x.
    public func computeBoundedTargetGain(rms: Double, noiseFloor: Double) -> Double {
        guard rms.isFinite, rms > 0 else { return 1.0 }
        // Rule 1: near-field speech gets strictly unity gain, never downward compression.
        if rms >= config.unityRmsThreshold { return 1.0 }

        let desired = config.targetRms / max(rms, 1e-6)
        let safeFloor = (noiseFloor.isFinite && noiseFloor > 1e-6) ? noiseFloor : 1e-6
        // Rule 2: SNR-bounded boost and absolute lifted-noise ceiling.
        let snrCap = min(config.maxGainLinear, config.snrCapMultiplier * (rms / safeFloor))
        let noiseCap = config.maxBoostedNoiseFloorRms / safeFloor
        let cap = max(1.0, min(config.maxGainLinear, min(snrCap, noiseCap)))
        return max(1.0, min(desired, cap))
    }

    /// Rule 3: initializes turn gain from voiced pre-roll frames so the first flushed
    /// syllable of a new soft turn arrives at steady gain with zero attack-ramp lag.
    public mutating func initializeTurnFromPreRoll(
        _ observations: [LevelerFrameObservation],
        isPlaybackActive: Bool
    ) -> Double {
        guard !isPlaybackActive,
              continuousNonSpeechMs >= config.newTurnNonSpeechMinMs else {
            return currentGainLinear
        }

        let voiced = observations.filter {
            !$0.isImpulseClamped
                && $0.sileroSpeechProb >= config.preRollVoicedMinProb
                && $0.rms.isFinite
                && $0.rms > 0
        }
        guard !voiced.isEmpty else { return currentGainLinear }

        let rmsValues = voiced.map(\.rms)
        let floorValues = voiced.map(\.noiseFloor).filter(\.isFinite)
        let repRms = Self.median(rmsValues)
        let repFloor = floorValues.isEmpty ? 0.0 : Self.median(floorValues)

        let initGain = computeBoundedTargetGain(rms: repRms, noiseFloor: repFloor)
        currentGainLinear = initGain
        previousAppliedGain = initGain
        continuousNonSpeechMs = 0.0
        return currentGainLinear
    }

    /// Rule 4: intra-turn ballistic update with frozen pause hold and slow relaxation.
    public mutating func stepGain(
        rms: Double,
        sileroSpeechProb: Double,
        noiseFloor: Double,
        frameDurationMs: Double,
        isPlaybackActive: Bool,
        isImpulseClamped: Bool
    ) -> Double {
        let dt = frameDurationMs.isFinite ? max(1.0, frameDurationMs) : 1.0

        if sileroSpeechProb < config.pauseRelaxBelowProb {
            continuousNonSpeechMs += dt
            let tau = config.tauPauseRelaxMs.isFinite ? max(1.0, config.tauPauseRelaxMs) : 1.0
            let alpha = 1.0 - exp(-dt / tau)
            currentGainLinear = max(1.0, currentGainLinear + (1.0 - currentGainLinear) * alpha)
        } else {
            continuousNonSpeechMs = 0.0
            if sileroSpeechProb >= config.speechUpdateMinProb
                && !isPlaybackActive
                && !isImpulseClamped {
                let target = computeBoundedTargetGain(rms: rms, noiseFloor: noiseFloor)
                let tauMs = target < currentGainLinear ? config.tauDownMs : config.tauUpMs
                let tau = tauMs.isFinite ? max(1.0, tauMs) : 1.0
                let alpha = 1.0 - exp(-dt / tau)
                currentGainLinear = max(
                    1.0,
                    min(config.maxGainLinear, currentGainLinear + (target - currentGainLinear) * alpha)
                )
            }
            // Hysteresis band, playback active, or impulse clamped: hold unchanged.
        }
        return currentGainLinear
    }

    /// Applies the current gain in place with a short linear frame-start ramp and
    /// hard peak-safety clamps on boosted frames. Leaves unity frames bit-exact.
    public mutating func applyInPlace(_ samples: inout [Float]) -> Double {
        if currentGainLinear <= 1.0001 && previousAppliedGain <= 1.0001 {
            previousAppliedGain = 1.0
            return 0.0
        }

        var framePeak = 0.0
        for sample in samples {
            let magnitude = abs(Double(sample))
            if magnitude.isFinite && magnitude > framePeak {
                framePeak = magnitude
            }
        }

        let ceiling = Double(config.peakSafetyCeiling)
        var effectiveGain = max(1.0, currentGainLinear)
        if framePeak > 0 {
            effectiveGain = max(1.0, min(currentGainLinear, ceiling / framePeak))
        }
        if !effectiveGain.isFinite {
            effectiveGain = 1.0
        }
        // Unity effective gain after the peak-safety cap must never hard-clip samples
        // to the -1 dBFS ceiling; leave the frame bit-exact and report 0 dB applied.
        if effectiveGain <= 1.0001 && previousAppliedGain <= 1.0001 {
            previousAppliedGain = 1.0
            return 0.0
        }

        let startGain = previousAppliedGain.isFinite ? previousAppliedGain : 1.0
        let rampCount = min(max(0, config.crossfadeSamples), samples.count)
        if rampCount > 0 {
            let denominator = Double(max(1, rampCount - 1))
            for i in 0..<rampCount {
                let progress = rampCount > 1 ? Double(i) / denominator : 1.0
                let gain = startGain + (effectiveGain - startGain) * progress
                let scaled = Double(samples[i]) * gain
                samples[i] = Self.clampedSample(scaled, ceiling: ceiling)
            }
        }
        if rampCount < samples.count {
            for i in rampCount..<samples.count {
                let scaled = Double(samples[i]) * effectiveGain
                samples[i] = Self.clampedSample(scaled, ceiling: ceiling)
            }
        }

        previousAppliedGain = effectiveGain
        return 20.0 * log10(effectiveGain)
    }

    /// Applies the current gain directly to a PCM16LE buffer. Unity frames are
    /// returned untouched (bit-exact, zero-copy).
    public mutating func applyToPCM16LE(_ pcm16LE: Data) -> (pcm16LE: Data, appliedGainDb: Double) {
        if currentGainLinear <= 1.0001 && previousAppliedGain <= 1.0001 {
            previousAppliedGain = 1.0
            return (pcm16LE, 0.0)
        }

        var floats = PCMCodec.decodeInt16DataToFloat32(pcm16LE)
        let gainDb = applyInPlace(&floats)
        let encoded = PCMCodec.encodeFloat32ToInt16DataWithMetrics(floats).pcm16
        return (encoded, gainDb)
    }

    private static func clampedSample(_ value: Double, ceiling: Double) -> Float {
        guard value.isFinite else { return 0 }
        let bounded = max(-ceiling, min(ceiling, value))
        return Float(bounded)
    }

    private static func median(_ values: [Double]) -> Double {
        guard !values.isEmpty else { return 0.0 }
        let sorted = values.sorted()
        let mid = sorted.count / 2
        if sorted.count % 2 == 0 {
            return 0.5 * (sorted[mid - 1] + sorted[mid])
        }
        return sorted[mid]
    }
}
