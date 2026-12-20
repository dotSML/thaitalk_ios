
/// Pure noise-floor + clipping window accumulator extracted from `LiveAudioEngine`.
public struct LiveAudioMeterState: Sendable, Equatable {
    public var noiseFloor: Double
    public var totalSamplesWindow: Int = 0
    public var clippedSamplesWindow: Int = 0

    public init(noiseFloor: Double = 0.005) {
        self.noiseFloor = noiseFloor
    }

    public mutating func update(
        frameRms: Double,
        sampleCount: Int,
        clippedSamples: Int,
        freezeNoiseFloor: Bool,
        isSpeech: Bool = false,
        freezeUpwardAdaptation: Bool = false
    ) -> (noiseFloor: Double, clippingRatio: Double) {
        // Never let speech raise the ambient noise floor. Previously the non-frozen EMA
        // converged toward speech RMS over continuous talking, raising both idle and
        // playback gate thresholds until real speech could no longer open the gate.
        // High-SNR un-gated frames (e.g. speech during the pre-open onset window) must
        // also not ratchet the floor upward; quiet-room downward decay still tracks.
        if !freezeNoiseFloor && !isSpeech {
            let isHighSnrUnGated = frameRms > noiseFloor * 1.85
            let shouldFreezeUpward = freezeUpwardAdaptation || isHighSnrUnGated
            if frameRms < noiseFloor {
                noiseFloor = max(0.0004, min(0.06, noiseFloor * 0.96 + frameRms * 0.04))
            } else if shouldFreezeUpward {
                // Hold the floor steady rather than dragging it up toward loud speech.
            } else if frameRms < noiseFloor * 1.8 {
                noiseFloor = max(0.0004, min(0.06, noiseFloor * 0.96 + frameRms * 0.04))
            } else {
                noiseFloor = max(0.0004, min(0.06, noiseFloor * 0.996 + frameRms * 0.004))
            }
        }
        totalSamplesWindow = max(1, (totalSamplesWindow * 95) / 100 + sampleCount)
        clippedSamplesWindow = max(0, (clippedSamplesWindow * 95) / 100 + clippedSamples)
        let ratio = min(1.0, Double(clippedSamplesWindow) / Double(totalSamplesWindow))
        return (noiseFloor, ratio)
    }
}

/// 20 Hz UI meter throttling with immediate state-change emission.
public struct LiveAudioMeterThrottle: Sendable, Equatable {
    public let minIntervalMs: Double
    private var lastEmitAtMs: Double = 0
    private var lastGateOpen = false
    private var lastShielded = false
    private var lastReason: EchoShieldReason = .open
    private var lastAmbientNoisy = false

    public init(minIntervalMs: Double = 50.0) {
        self.minIntervalMs = minIntervalMs
    }

    public mutating func shouldEmit(
        nowMs: Double,
        gateOpen: Bool,
        shielded: Bool,
        shieldReason: EchoShieldReason,
        isAmbientNoisy: Bool
    ) -> Bool {
        let stateChanged = gateOpen != lastGateOpen
            || shielded != lastShielded
            || shieldReason != lastReason
            || isAmbientNoisy != lastAmbientNoisy
        let intervalElapsed = (nowMs - lastEmitAtMs) >= minIntervalMs
        if stateChanged || intervalElapsed {
            lastEmitAtMs = nowMs
            lastGateOpen = gateOpen
            lastShielded = shielded
            lastReason = shieldReason
            lastAmbientNoisy = isAmbientNoisy
            return true
        }
        return false
    }
}

public enum LiveAudioLevel {
    public static func normalizedLevel(rms: Double) -> Double {
        min(1.0, max(0.0, rms * 12.0))
    }

    public static func gateLevel(rms: Double, gateOpen: Bool) -> Double {
        let level = normalizedLevel(rms: rms)
        return gateOpen ? level : level * 0.25
    }
}
