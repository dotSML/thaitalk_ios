import Foundation

/// Configuration for the 1 ms sub-frame impulse outlier meter and mechanical spike clamp.
public struct SubFrameImpulseClampConfig: Sendable, Equatable {
    /// 1 ms sub-frame size at 16 kHz.
    public var subFrameSamples: Int = 16
    /// <= 3 ms isolated mechanical impulse; longer transients (e.g. 10-80 ms plosive bursts) are never touched.
    public var maxSpikeSubFrames: Int = 3
    public var minSpikePeak: Float = 0.30
    /// Sub-frame RMS or peak-envelope exceeds 5.0 * medRMS.
    public var spikeTriggerRatio: Float = 5.0
    /// Attenuate qualifying 1-3 ms sub-frames to 4.5 * medRMS.
    public var spikeClampRatio: Float = 4.5
    /// Prevents division-by-zero in digital silence.
    public var minFloorRms: Float = 0.0005
    /// 1 ms algorithmic lookahead so cosine edges and cross-boundary spikes are handled smoothly; 0 disables lookahead.
    public var lookaheadSamples: Int = 16

    public init(
        subFrameSamples: Int = 16,
        maxSpikeSubFrames: Int = 3,
        minSpikePeak: Float = 0.30,
        spikeTriggerRatio: Float = 5.0,
        spikeClampRatio: Float = 4.5,
        minFloorRms: Float = 0.0005,
        lookaheadSamples: Int = 16
    ) {
        self.subFrameSamples = subFrameSamples
        self.maxSpikeSubFrames = maxSpikeSubFrames
        self.minSpikePeak = minSpikePeak
        self.spikeTriggerRatio = spikeTriggerRatio
        self.spikeClampRatio = spikeClampRatio
        self.minFloorRms = minFloorRms
        self.lookaheadSamples = lookaheadSamples
    }
}

public struct SubFrameImpulseClampResult: Sendable, Equatable {
    /// Median of the 1 ms sub-frame RMS values across the frame.
    public let medRms: Double
    /// Whole-frame RMS before clamping.
    public let rawFrameRms: Double
    /// Whole-frame RMS after clamping.
    public let postFrameRms: Double
    public let isImpulseClamped: Bool
    public let clampedSubFrameCount: Int

    public init(
        medRms: Double,
        rawFrameRms: Double,
        postFrameRms: Double,
        isImpulseClamped: Bool,
        clampedSubFrameCount: Int
    ) {
        self.medRms = medRms
        self.rawFrameRms = rawFrameRms
        self.postFrameRms = postFrameRms
        self.isImpulseClamped = isImpulseClamped
        self.clampedSubFrameCount = clampedSubFrameCount
    }
}

private struct ImpulseSubFrame: Sendable {
    var samples: [Float]
    let rms: Float
    let peak: Float
    let frameID: Int
    let localStart: Int
    let baseFloor: Float
    let qualificationThreshold: Float
    let isTriggered: Bool
}

/// Pure-Swift 1 ms sub-frame median outlier meter and mechanical impulse clamp.
///
/// Normal speech and longer transients (10-80 ms plosive bursts) pass through bit-exact.
/// When lookahead is enabled the output is a sample-exact delayed copy of the input unless
/// an isolated qualifying 1-3 ms spike is clamped.
public struct SubFrameImpulseClamp: Sendable {
    public let config: SubFrameImpulseClampConfig

    private let subFrameSize: Int
    private let effectiveDelaySamples: Int
    private var outputQueue: [Float]
    private var heldNormal: ImpulseSubFrame?
    private var activeRun: [ImpulseSubFrame] = []
    private var runLength: Int = 0
    private var isLongRun: Bool = false
    private var runMaxPeak: Float = 0
    private var runMaxRms: Float = 0
    private var runMaxQualificationThreshold: Float = 0
    private var runMaxBaseFloor: Float = 0
    private var frameCounter: Int = 0

    public init(config: SubFrameImpulseClampConfig = SubFrameImpulseClampConfig()) {
        self.config = config
        let safeSubFrameSize = max(1, config.subFrameSamples)
        self.subFrameSize = safeSubFrameSize
        let delay: Int
        if config.lookaheadSamples > 0 {
            // A one-sub-frame lookahead is required to classify cross-boundary runs.
            delay = max(config.lookaheadSamples, safeSubFrameSize)
        } else {
            delay = 0
        }
        self.effectiveDelaySamples = delay
        self.outputQueue = [Float](repeating: 0, count: delay)
    }

    public mutating func reset() {
        outputQueue = [Float](repeating: 0, count: effectiveDelaySamples)
        heldNormal = nil
        activeRun.removeAll(keepingCapacity: false)
        runLength = 0
        isLongRun = false
        runMaxPeak = 0
        runMaxRms = 0
        runMaxQualificationThreshold = 0
        runMaxBaseFloor = 0
        frameCounter = 0
    }

    public mutating func processInPlace(_ samples: inout [Float]) -> SubFrameImpulseClampResult {
        let count = samples.count
        guard count > 0 else {
            return SubFrameImpulseClampResult(
                medRms: 0,
                rawFrameRms: 0,
                postFrameRms: 0,
                isImpulseClamped: false,
                clampedSubFrameCount: 0
            )
        }

        frameCounter &+= 1
        let currentFrameID = frameCounter
        // Sanitize non-finite samples up front so every deferred sub-frame, lookahead path,
        // and pass-through output remains finite-safe.
        let original = samples.map { $0.isFinite ? $0 : 0 }

        var rawSumSq = 0.0
        for sample in original {
            let value = sample.isFinite ? Double(sample) : 0.0
            rawSumSq += value * value
        }
        let rawFrameRms = sqrt(rawSumSq / Double(count))

        // 1. Partition into 1 ms sub-frames and compute RMS + peak.
        var subFrameValues: [Float] = []
        var pendingRecords: [ImpulseSubFrame] = []
        subFrameValues.reserveCapacity((count + subFrameSize - 1) / subFrameSize)
        pendingRecords.reserveCapacity((count + subFrameSize - 1) / subFrameSize)

        var start = 0
        while start < count {
            let end = min(start + subFrameSize, count)
            let length = end - start
            var sumSq = 0.0
            var peak: Float = 0
            for index in start..<end {
                let sample = original[index]
                let finite = sample.isFinite ? sample : 0
                let value = Double(finite)
                sumSq += value * value
                let magnitude = abs(finite)
                if magnitude > peak { peak = magnitude }
            }
            let rms = Float(sqrt(sumSq / Double(length)))
            subFrameValues.append(rms)
            pendingRecords.append(
                ImpulseSubFrame(
                    samples: Array(original[start..<end]),
                    rms: rms,
                    peak: peak,
                    frameID: currentFrameID,
                    localStart: start,
                    baseFloor: 0,
                    qualificationThreshold: 0,
                    isTriggered: false
                )
            )
            start = end
        }

        // 2. Exact median of sub-frame RMS values.
        let medRms = Self.median(of: subFrameValues)
        let baseFloor = max(config.minFloorRms, Float(medRms))
        let triggerThreshold = max(config.minFloorRms, config.spikeTriggerRatio * Float(medRms))
        let qualificationThreshold = config.spikeTriggerRatio * baseFloor

        var subFrames: [ImpulseSubFrame] = []
        subFrames.reserveCapacity(pendingRecords.count)
        for var record in pendingRecords {
            let primaryTrigger = record.rms > triggerThreshold
            let peakAssistedTrigger = record.peak >= config.minSpikePeak && record.rms > baseFloor
            let triggered = primaryTrigger || peakAssistedTrigger
            record = ImpulseSubFrame(
                samples: record.samples,
                rms: record.rms,
                peak: record.peak,
                frameID: record.frameID,
                localStart: record.localStart,
                baseFloor: baseFloor,
                qualificationThreshold: qualificationThreshold,
                isTriggered: triggered
            )
            subFrames.append(record)
        }

        var postSamples = original
        var clampedCountThisCall = 0
        let maxSpikeSubFrames = max(0, config.maxSpikeSubFrames)

        for sub in subFrames {
            if runLength == 0 {
                if sub.isTriggered {
                    runLength = 1
                    runMaxPeak = sub.peak
                    runMaxRms = sub.rms
                    runMaxQualificationThreshold = sub.qualificationThreshold
                    runMaxBaseFloor = sub.baseFloor
                    activeRun = [sub]
                    isLongRun = false
                    if maxSpikeSubFrames <= 0 {
                        if let held = heldNormal {
                            outputQueue.append(contentsOf: held.samples)
                            heldNormal = nil
                        }
                        for runSub in activeRun {
                            outputQueue.append(contentsOf: runSub.samples)
                        }
                        activeRun.removeAll(keepingCapacity: true)
                        isLongRun = true
                    }
                } else {
                    if let held = heldNormal {
                        outputQueue.append(contentsOf: held.samples)
                    }
                    heldNormal = sub
                }
            } else if isLongRun {
                if sub.isTriggered {
                    runLength = min(runLength + 1, 1_000_000)
                    outputQueue.append(contentsOf: sub.samples)
                } else {
                    runLength = 0
                    isLongRun = false
                    activeRun.removeAll(keepingCapacity: true)
                    runMaxPeak = 0
                    runMaxRms = 0
                    runMaxQualificationThreshold = 0
                    runMaxBaseFloor = 0
                    heldNormal = sub
                }
            } else {
                // Active short run with 1...maxSpikeSubFrames sub-frames so far.
                if sub.isTriggered {
                    runLength += 1
                    if sub.peak > runMaxPeak { runMaxPeak = sub.peak }
                    if sub.rms > runMaxRms { runMaxRms = sub.rms }
                    if sub.qualificationThreshold > runMaxQualificationThreshold {
                        runMaxQualificationThreshold = sub.qualificationThreshold
                    }
                    if sub.baseFloor > runMaxBaseFloor { runMaxBaseFloor = sub.baseFloor }
                    activeRun.append(sub)
                    if runLength > maxSpikeSubFrames {
                        if let held = heldNormal {
                            outputQueue.append(contentsOf: held.samples)
                            heldNormal = nil
                        }
                        for runSub in activeRun {
                            outputQueue.append(contentsOf: runSub.samples)
                        }
                        activeRun.removeAll(keepingCapacity: true)
                        isLongRun = true
                    }
                } else {
                    let qualifies = runLength >= 1
                        && runLength <= maxSpikeSubFrames
                        && runMaxPeak >= config.minSpikePeak
                        && runMaxRms > runMaxQualificationThreshold

                    if qualifies && !activeRun.isEmpty {
                        let targetRms = config.spikeClampRatio * max(config.minFloorRms, runMaxBaseFloor)
                        var firstGain: Float = 1
                        var lastGain: Float = 1
                        var hasGain = false

                        for index in activeRun.indices {
                            let gain = min(Float(1.0), targetRms / max(activeRun[index].rms, 1e-6))
                            if !hasGain {
                                firstGain = gain
                                hasGain = true
                            }
                            lastGain = gain
                            if gain < 1.0 {
                                let scaled = activeRun[index].samples.map { $0 * gain }
                                activeRun[index].samples = scaled
                                Self.recordPostSamples(
                                    activeRun[index],
                                    currentFrameID: currentFrameID,
                                    into: &postSamples
                                )
                                clampedCountThisCall += 1
                            }
                        }

                        if let held = heldNormal {
                            var ramped = held
                            if hasGain && firstGain < 1.0 {
                                ramped = applyLeadingRamp(to: ramped, targetGain: firstGain)
                                Self.recordPostSamples(
                                    ramped,
                                    currentFrameID: currentFrameID,
                                    into: &postSamples
                                )
                            }
                            outputQueue.append(contentsOf: ramped.samples)
                            heldNormal = nil
                        }

                        for runSub in activeRun {
                            outputQueue.append(contentsOf: runSub.samples)
                        }

                        var closing = sub
                        if hasGain && lastGain < 1.0 {
                            closing = applyTrailingRamp(to: closing, targetGain: lastGain)
                            Self.recordPostSamples(
                                closing,
                                currentFrameID: currentFrameID,
                                into: &postSamples
                            )
                        }
                        heldNormal = closing
                    } else {
                        if let held = heldNormal {
                            outputQueue.append(contentsOf: held.samples)
                            heldNormal = nil
                        }
                        for runSub in activeRun {
                            outputQueue.append(contentsOf: runSub.samples)
                        }
                        heldNormal = sub
                    }

                    activeRun.removeAll(keepingCapacity: true)
                    runLength = 0
                    isLongRun = false
                    runMaxPeak = 0
                    runMaxRms = 0
                    runMaxQualificationThreshold = 0
                    runMaxBaseFloor = 0
                }
            }
        }

        // Emit exactly `count` samples; move deferred sub-frames into the output FIFO as needed.
        while outputQueue.count < count {
            if let held = heldNormal {
                outputQueue.append(contentsOf: held.samples)
                heldNormal = nil
            } else if !activeRun.isEmpty {
                let oldest = activeRun.removeFirst()
                outputQueue.append(contentsOf: oldest.samples)
            } else {
                break
            }
        }

        let available = outputQueue.count >= count
        var output = [Float]()
        output.reserveCapacity(count)
        if available {
            output.append(contentsOf: outputQueue.prefix(count))
            outputQueue.removeFirst(count)
        } else {
            output.append(contentsOf: outputQueue)
            outputQueue.removeAll(keepingCapacity: true)
            if output.count < count {
                output.append(contentsOf: [Float](repeating: 0, count: count - output.count))
            }
        }
        samples = output

        var postSumSq = 0.0
        for sample in postSamples {
            let value = sample.isFinite ? Double(sample) : 0.0
            postSumSq += value * value
        }
        let postFrameRms = sqrt(postSumSq / Double(count))

        return SubFrameImpulseClampResult(
            medRms: medRms,
            rawFrameRms: rawFrameRms,
            postFrameRms: postFrameRms,
            isImpulseClamped: clampedCountThisCall > 0,
            clampedSubFrameCount: clampedCountThisCall
        )
    }

    private static func median(of values: [Float]) -> Double {
        guard !values.isEmpty else { return 0 }
        let sorted = values.sorted()
        let middle = sorted.count / 2
        if sorted.count % 2 == 1 {
            return Double(sorted[middle])
        }
        return (Double(sorted[middle - 1]) + Double(sorted[middle])) * 0.5
    }

    private static func recordPostSamples(
        _ sub: ImpulseSubFrame,
        currentFrameID: Int,
        into postSamples: inout [Float]
    ) {
        guard sub.frameID == currentFrameID, !sub.samples.isEmpty else { return }
        let end = min(sub.localStart + sub.samples.count, postSamples.count)
        guard sub.localStart >= 0, sub.localStart < end else { return }
        postSamples.replaceSubrange(
            sub.localStart..<end,
            with: sub.samples[0..<(end - sub.localStart)]
        )
    }

    private func applyLeadingRamp(to sub: ImpulseSubFrame, targetGain: Float) -> ImpulseSubFrame {
        var result = sub
        let sampleCount = result.samples.count
        guard sampleCount > 0 else { return result }
        let rampCount = max(1, min(subFrameSize, sampleCount))
        let denominator = Double(rampCount)
        for index in 0..<sampleCount {
            let rampIndex = min(index + 1, rampCount)
            let weight = 0.5 * (1.0 - cos(Double.pi * Double(rampIndex) / denominator))
            let gain = 1.0 - (1.0 - Double(targetGain)) * weight
            result.samples[index] *= Float(gain)
        }
        return result
    }

    private func applyTrailingRamp(to sub: ImpulseSubFrame, targetGain: Float) -> ImpulseSubFrame {
        var result = sub
        let sampleCount = result.samples.count
        guard sampleCount > 0 else { return result }
        let rampCount = max(1, min(subFrameSize, sampleCount))
        let denominator = Double(rampCount)
        for index in 0..<sampleCount {
            let rampIndex = min(index + 1, rampCount)
            let weight = 0.5 * (1.0 - cos(Double.pi * Double(rampIndex) / denominator))
            let gain = Double(targetGain) + (1.0 - Double(targetGain)) * weight
            result.samples[index] *= Float(gain)
        }
        return result
    }
}
