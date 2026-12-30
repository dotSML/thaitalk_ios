import Foundation

/// Pure-Swift lookahead true-peak limiter for linear TTS playback conditioning.
///
/// The limiter is deliberately linear below the ceiling: when the incoming signal's
/// estimated true peak stays within `ceilingLinear`, the applied gain remains exactly
/// `1.0` (no waveshaping / `tanh` distortion). When a peak exceeds the ceiling, gain
/// is reduced linearly across the lookahead window and released exponentially.
public struct PlaybackTruePeakLimiter: Sendable {
    public static let defaultCeilingLinear: Float = 0.84139514
    public static let defaultLookaheadMs: Double = 1.5
    public static let defaultReleaseMs: Double = 50.0

    public let sampleRate: Double
    public let ceilingLinear: Float
    public let lookaheadSamples: Int
    public let releaseMs: Double

    private let ceiling: Double
    private let releaseAlpha: Double
    private let attackStepDenominator: Double
    private var delayLine: [Double]
    private var targetLine: [Double]
    private var writeIndex: Int = 0
    private var currentGain: Double = 1.0
    private var history0: Double = 0
    private var history1: Double = 0
    private var history2: Double = 0
    private var processedSamples: Int = 0

    public init(
        sampleRate: Double = 24_000.0,
        ceilingLinear: Float = 0.84139514,
        lookaheadMs: Double = 1.5,
        releaseMs: Double = 50.0
    ) {
        let safeRate = (sampleRate.isFinite && sampleRate > 0) ? sampleRate : 24_000.0
        let safeCeiling: Float
        if ceilingLinear.isFinite && ceilingLinear > 0 {
            safeCeiling = ceilingLinear
        } else {
            safeCeiling = Self.defaultCeilingLinear
        }
        let safeLookaheadMs = (lookaheadMs.isFinite && lookaheadMs > 0)
            ? lookaheadMs
            : Self.defaultLookaheadMs
        let safeReleaseMs = (releaseMs.isFinite && releaseMs > 0)
            ? releaseMs
            : Self.defaultReleaseMs
        let lookahead = max(2, Int(jsRound((safeLookaheadMs / 1000.0) * safeRate)))
        let releaseSamples = max(1.0, (safeReleaseMs / 1000.0) * safeRate)

        self.sampleRate = safeRate
        self.ceilingLinear = safeCeiling
        self.lookaheadSamples = lookahead
        self.releaseMs = safeReleaseMs
        self.ceiling = Double(safeCeiling)
        self.releaseAlpha = 1.0 - exp(-1.0 / releaseSamples)
        self.attackStepDenominator = Double(max(1, lookahead - 1))
        self.delayLine = [Double](repeating: 0.0, count: lookahead)
        self.targetLine = [Double](repeating: 1.0, count: lookahead)
    }

    public mutating func reset() {
        let count = lookaheadSamples
        delayLine = [Double](repeating: 0.0, count: count)
        targetLine = [Double](repeating: 1.0, count: count)
        writeIndex = 0
        currentGain = 1.0
        history0 = 0
        history1 = 0
        history2 = 0
        processedSamples = 0
    }

    public mutating func processSample(_ sample: Float) -> Float {
        let x = sample.isFinite ? Double(sample) : 0.0
        let count = lookaheadSamples
        let index = writeIndex

        let outSample = delayLine[index]
        let outTarget = targetLine[index]

        let absX = abs(x)
        let sampleTarget: Double = absX > ceiling ? ceiling / absX : 1.0
        delayLine[index] = x
        targetLine[index] = sampleTarget

        // 2x inter-sample true-peak estimate for the interval between the two most
        // recent samples using a 4-tap half-band midpoint plus a cubic-style overshoot guard.
        if processedSamples >= 2 {
            let midpoint = (-history2 + 9.0 * history1 + 9.0 * history0 - x) / 16.0
            let intervalPeak = max(abs(history1), abs(history0), abs(midpoint))
            if intervalPeak > ceiling {
                let requiredGain = ceiling / intervalPeak
                let prevIndex = (index - 1 + count) % count
                if requiredGain < targetLine[prevIndex] {
                    targetLine[prevIndex] = requiredGain
                }
                let prevPrevIndex = (index - 2 + count) % count
                if requiredGain < targetLine[prevPrevIndex] {
                    targetLine[prevPrevIndex] = requiredGain
                }
            }
        }

        history2 = history1
        history1 = history0
        history0 = x
        processedSamples = min(3, processedSamples + 1)

        var windowMin = outTarget
        for value in targetLine where value < windowMin {
            windowMin = value
        }

        if windowMin < currentGain {
            let attackStep = (1.0 - windowMin) / attackStepDenominator
            currentGain = max(windowMin, currentGain - attackStep)
        } else if windowMin > currentGain {
            let releaseTarget = min(1.0, windowMin)
            if releaseTarget > currentGain {
                currentGain += (releaseTarget - currentGain) * releaseAlpha
                if currentGain > releaseTarget {
                    currentGain = releaseTarget
                }
            }
        }
        if windowMin >= 1.0 && currentGain > 1.0 {
            currentGain = 1.0
        }

        var output = outSample * currentGain
        if output > ceiling {
            output = ceiling
        } else if output < -ceiling {
            output = -ceiling
        }

        writeIndex = index + 1 == count ? 0 : index + 1
        return Float(output)
    }

    public mutating func processInPlace(_ samples: inout [Float]) {
        for index in samples.indices {
            let input = samples[index]
            samples[index] = processSample(input)
        }
    }
}

/// Pure-Swift playback audio conditioner: optional 2nd-order Butterworth HPF,
/// raised-cosine onset ramp, and optional true-peak limiter.
public struct PlaybackAudioConditioner: Sendable {
    public static let defaultHighPassCutoffHz: Double = 160.0
    public static let defaultSampleRateHz: Double = 24_000.0
    public static let defaultTruePeakCeilingLinear: Float = 0.84139514

    public private(set) var highPassCutoffHz: Double
    public private(set) var highPassEnabled: Bool
    public private(set) var limiterEnabled: Bool

    private var sampleRateHz: Double
    private var highPassFilter: ButterworthHighPassFilter
    private var limiter: PlaybackTruePeakLimiter
    private let limiterCeilingLinear: Float

    public init(
        highPassCutoffHz: Double = 160.0,
        sampleRate: Double = 24_000.0,
        limiterEnabled: Bool = true,
        ceilingLinear: Float = 0.84139514
    ) {
        let safeRate = Self.sanitizedSampleRate(sampleRate)
        let safeCutoff = Self.sanitizedCutoff(highPassCutoffHz)
        let safeCeiling: Float
        if ceilingLinear.isFinite && ceilingLinear > 0 {
            safeCeiling = ceilingLinear
        } else {
            safeCeiling = Self.defaultTruePeakCeilingLinear
        }
        self.sampleRateHz = safeRate
        self.highPassCutoffHz = safeCutoff
        self.highPassEnabled = safeCutoff > 0
        self.limiterEnabled = limiterEnabled
        self.limiterCeilingLinear = safeCeiling
        self.highPassFilter = ButterworthHighPassFilter(
            cutoffHz: safeCutoff > 0 ? safeCutoff : Self.defaultHighPassCutoffHz,
            sampleRate: safeRate
        )
        self.limiter = PlaybackTruePeakLimiter(
            sampleRate: safeRate,
            ceilingLinear: safeCeiling
        )
    }

    public mutating func configure(
        highPassCutoffHz: Double,
        sampleRate: Double = 24_000.0,
        limiterEnabled: Bool = true
    ) {
        let safeRate = Self.sanitizedSampleRate(sampleRate)
        let safeCutoff = Self.sanitizedCutoff(highPassCutoffHz)
        self.sampleRateHz = safeRate
        self.highPassCutoffHz = safeCutoff
        self.highPassEnabled = safeCutoff > 0
        self.limiterEnabled = limiterEnabled
        self.highPassFilter.configure(
            cutoffHz: safeCutoff > 0 ? safeCutoff : Self.defaultHighPassCutoffHz,
            sampleRate: safeRate
        )
        self.highPassFilter.reset()
        self.limiter = PlaybackTruePeakLimiter(
            sampleRate: safeRate,
            ceilingLinear: limiterCeilingLinear
        )
    }

    public mutating func reset() {
        highPassFilter.reset()
        limiter.reset()
    }

    public mutating func processInPlace(
        _ samples: inout [Float],
        rampTotalSamples: Int = 0,
        rampSamplesApplied: inout Int
    ) {
        if highPassEnabled {
            highPassFilter.processInPlace(&samples)
        }
        if rampTotalSamples > 0 {
            var applied = max(0, rampSamplesApplied)
            if applied < rampTotalSamples {
                let total = Double(rampTotalSamples)
                var index = 0
                while index < samples.count && applied < rampTotalSamples {
                    let progress = Double(applied) / total
                    let gain = Float(0.5 * (1.0 - cos(Double.pi * progress)))
                    samples[index] *= gain
                    applied += 1
                    index += 1
                }
                rampSamplesApplied = min(rampTotalSamples, applied)
            } else if rampSamplesApplied != rampTotalSamples {
                rampSamplesApplied = rampTotalSamples
            }
        } else if rampSamplesApplied < 0 {
            rampSamplesApplied = 0
        }
        if limiterEnabled {
            limiter.processInPlace(&samples)
        }
    }

    private static func sanitizedSampleRate(_ value: Double) -> Double {
        guard value.isFinite && value > 0 else { return defaultSampleRateHz }
        return max(1_000.0, value)
    }

    private static func sanitizedCutoff(_ value: Double) -> Double {
        guard value.isFinite else { return defaultHighPassCutoffHz }
        if value <= 0 { return 0.0 }
        return min(250.0, max(40.0, value))
    }
}
