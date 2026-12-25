
import Foundation

/// Pure noise-floor + clipping window accumulator extracted from `LiveAudioEngine`.
public struct LiveAudioMeterState: Sendable, Equatable {
    private enum NoiseFloor {
        static let minValue = 0.0004
        static let maxValue = 0.06
        static let speechRatioGate = 1.25
        static let quietDecayRate = 0.96
        static let quietInputRate = 0.04
        static let nearFloorDecayRate = 0.992
        static let nearFloorInputRate = 0.008
        /// Frames (~75 * 20ms = 1.5s) of continuous elevated non-speech ambient noise
        /// before the floor is allowed to drift upward toward the room level.
        static let stationaryElevatedFrameThreshold = 75
        static let stationaryElevatedAlpha = 0.005
        static let stationaryAmbientCeiling = 0.045
    }

    public var noiseFloor: Double
    public var totalSamplesWindow: Int = 0
    public var clippedSamplesWindow: Int = 0
    public private(set) var consecutiveElevatedNoiseFrames: Int = 0

    public init(noiseFloor: Double = 0.005) {
        self.noiseFloor = noiseFloor
    }

    /// Resets the adaptive meter for a new capture/session: restores the baseline noise
    /// floor, clears the stationary-elevated-noise streak, and zeroes clipping windows.
    public mutating func resetWindow(noiseFloor: Float) {
        self.noiseFloor = Double(noiseFloor)
        totalSamplesWindow = 0
        clippedSamplesWindow = 0
        consecutiveElevatedNoiseFrames = 0
    }

    private mutating func adaptNoiseFloor(
        frameRms: Double,
        freezeNoiseFloor: Bool,
        isSpeech: Bool,
        freezeUpwardAdaptation: Bool
    ) {
        if isSpeech || freezeNoiseFloor {
            consecutiveElevatedNoiseFrames = 0
            return
        }
        let isHighSnrUnGated = frameRms > noiseFloor * NoiseFloor.speechRatioGate
        if isHighSnrUnGated {
            if consecutiveElevatedNoiseFrames < Int.max {
                consecutiveElevatedNoiseFrames += 1
            }
        } else {
            consecutiveElevatedNoiseFrames = 0
        }
        let shouldFreezeUpward = freezeUpwardAdaptation || isHighSnrUnGated
        if frameRms < noiseFloor {
            // Quiet-room downward decay stays brisk so the floor tracks real silence.
            noiseFloor = max(
                NoiseFloor.minValue,
                min(
                    NoiseFloor.maxValue,
                    noiseFloor * NoiseFloor.quietDecayRate + frameRms * NoiseFloor.quietInputRate
                )
            )
        } else if isHighSnrUnGated,
                  consecutiveElevatedNoiseFrames >= NoiseFloor.stationaryElevatedFrameThreshold {
            // A stationary noisy room (steady non-speech ambient audio above 1.25x floor for
            // ~1.5s) must eventually raise the floor instead of freezing forever at the old
            // quiet-room value. Very slow alpha and a sane ceiling keep brief speech from
            // ratcheting the floor upward.
            let target = min(frameRms, NoiseFloor.stationaryAmbientCeiling)
            let alpha = NoiseFloor.stationaryElevatedAlpha
            let converged = noiseFloor * (1 - alpha) + target * alpha
            noiseFloor = max(
                NoiseFloor.minValue,
                min(NoiseFloor.stationaryAmbientCeiling, converged)
            )
        } else if shouldFreezeUpward {
            // Hold the floor steady rather than dragging it up toward soft far-field speech
            // or louder foreground audio (anything > 1.25x floor is treated as speech signal).
        } else {
            // Only tiny near-floor fluctuations (< 1.25x) adapt upward, and very slowly.
            noiseFloor = max(
                NoiseFloor.minValue,
                min(
                    NoiseFloor.maxValue,
                    noiseFloor * NoiseFloor.nearFloorDecayRate + frameRms * NoiseFloor.nearFloorInputRate
                )
            )
        }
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
        adaptNoiseFloor(
            frameRms: frameRms,
            freezeNoiseFloor: freezeNoiseFloor,
            isSpeech: isSpeech,
            freezeUpwardAdaptation: freezeUpwardAdaptation
        )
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
    private static let normalizedGain = 12.0
    private static let closedGateAttenuation = 0.25

    public static func normalizedLevel(rms: Double) -> Double {
        min(1.0, max(0.0, rms * normalizedGain))
    }

    public static func gateLevel(rms: Double, gateOpen: Bool) -> Double {
        let level = normalizedLevel(rms: rms)
        return gateOpen ? level : level * closedGateAttenuation
    }
}

/// Pure, deterministic smoothing envelope for Simultaneous Speech tabletop speakerphone
/// ducking. One-pole exponential smoothing toward `clamp(targetDuckGain, 0.35...1.0)` with
/// ~60 ms attack when ducking and toward `1.0` with ~280 ms release when not ducking.
/// Broken out of `LiveAudioEngine` so the float math is Linux-testable in `KhuuCore`.
public struct SimultaneousDuckingEnvelope: Sendable, Equatable {
    public static let minGain: Double = 0.35
    public static let maxGain: Double = 1.0
    public static let attackMs: Double = 60
    public static let releaseMs: Double = 280
    private static let maxStepDurationMs = 1_000.0
    private static let envelopeSnapEpsilon: Float = 0.0005

    private var currentGain: Float = 1.0

    public init() {}

    /// Current smoothed gain in `0.35...1.0` (initially `1.0`).
    public var gain: Float { currentGain }

    /// Resets the envelope to unity gain and returns `1.0`.
    @discardableResult
    public mutating func reset() -> Float {
        currentGain = 1.0
        return currentGain
    }

    /// Advances the envelope by `frameMs` and returns the new gain in `0.35...1.0`.
    /// Invalid/non-finite inputs are handled deterministically.
    public mutating func step(
        shouldDuck: Bool,
        targetDuckGain: Double,
        frameMs: Double = 20
    ) -> Float {
        let sanitizedTarget = targetDuckGain.isFinite ? targetDuckGain : Self.maxGain
        let clampedTarget = min(Self.maxGain, max(Self.minGain, sanitizedTarget))
        let target = Float(shouldDuck ? clampedTarget : Self.maxGain)
        let safeFrameMs = (frameMs.isFinite && frameMs > 0) ? min(frameMs, Self.maxStepDurationMs) : 0
        let timeConstantMs = shouldDuck ? Self.attackMs : Self.releaseMs
        let alpha = safeFrameMs > 0
            ? Float(1.0 - exp(-safeFrameMs / timeConstantMs))
            : 0
        currentGain += (target - currentGain) * alpha
        currentGain = min(Float(Self.maxGain), max(Float(Self.minGain), currentGain))
        if abs(target - currentGain) < Self.envelopeSnapEpsilon {
            currentGain = target
        }
        return currentGain
    }
}
