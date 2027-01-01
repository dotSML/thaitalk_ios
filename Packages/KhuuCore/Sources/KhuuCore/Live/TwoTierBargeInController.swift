import Foundation

/// Configuration for the two-tier barge-in controller during active speaker playback.
public struct TwoTierBargeInConfig: Sendable, Equatable {
    public var tierAProbThreshold: Double = 0.60
    /// 2 x 32 ms = 64 ms -> < 80 ms reversible duck.
    public var tierAConsecutiveChunks: Int = 2
    /// -6 dB.
    public var tierADuckGain: Float = 0.50
    /// Hysteresis release threshold.
    public var tierAReleaseProbThreshold: Double = 0.45
    /// Brief hold before releasing duck back to 1.0.
    public var tierAReleaseHoldMs: Double = 160.0
    public var tierAAttackMs: Double = 50.0
    public var tierAReleaseMs: Double = 300.0
    public var tierBProbThreshold: Double = 0.78
    public var tierBSustainedMs: Double = 220.0
    public var coldStartGuardMs: Double = 200.0

    public init(
        tierAProbThreshold: Double = 0.60,
        tierAConsecutiveChunks: Int = 2,
        tierADuckGain: Float = 0.50,
        tierAReleaseProbThreshold: Double = 0.45,
        tierAReleaseHoldMs: Double = 160.0,
        tierAAttackMs: Double = 50.0,
        tierAReleaseMs: Double = 300.0,
        tierBProbThreshold: Double = 0.78,
        tierBSustainedMs: Double = 220.0,
        coldStartGuardMs: Double = 200.0
    ) {
        self.tierAProbThreshold = tierAProbThreshold
        self.tierAConsecutiveChunks = tierAConsecutiveChunks
        self.tierADuckGain = tierADuckGain
        self.tierAReleaseProbThreshold = tierAReleaseProbThreshold
        self.tierAReleaseHoldMs = tierAReleaseHoldMs
        self.tierAAttackMs = tierAAttackMs
        self.tierAReleaseMs = tierAReleaseMs
        self.tierBProbThreshold = tierBProbThreshold
        self.tierBSustainedMs = tierBSustainedMs
        self.coldStartGuardMs = coldStartGuardMs
    }
}

public enum TwoTierBargeInStopReason: String, Sendable, Equatable {
    case sustainedLocalVad
    case sonioxProvisionalTokens
}

public struct TwoTierBargeInUpdate: Sendable, Equatable {
    /// 1.0 normal, 0.50 Tier A active.
    public let targetDuckGain: Float
    /// 50 ms attack, 300 ms release, 0 unchanged.
    public let rampMs: Double
    public let tierADuckActive: Bool
    public let tierADuckJustEngaged: Bool
    public let speechOnsetMs: Double?
    public let shouldStopPlayback: Bool
    public let stopReason: TwoTierBargeInStopReason?

    public init(
        targetDuckGain: Float = 1.0,
        rampMs: Double = 0.0,
        tierADuckActive: Bool = false,
        tierADuckJustEngaged: Bool = false,
        speechOnsetMs: Double? = nil,
        shouldStopPlayback: Bool = false,
        stopReason: TwoTierBargeInStopReason? = nil
    ) {
        self.targetDuckGain = targetDuckGain
        self.rampMs = rampMs
        self.tierADuckActive = tierADuckActive
        self.tierADuckJustEngaged = tierADuckJustEngaged
        self.speechOnsetMs = speechOnsetMs
        self.shouldStopPlayback = shouldStopPlayback
        self.stopReason = stopReason
    }
}

/// Two-tier barge-in controller:
/// - Tier A: fast reversible ducking on local Silero speech probability.
/// - Tier B: confirmed playback stop on sustained local VAD or non-echo provisional Soniox tokens.
public struct TwoTierBargeInController: Sendable {
    public let config: TwoTierBargeInConfig

    private var tierADuckActive: Bool = false
    private var tierAConsecutiveCount: Int = 0
    private var tierAUnadvancedAccumMs: Double = 0
    private var tierAReleaseHoldAccumMs: Double = 0
    private var tierBSustainedAccumMs: Double = 0
    private var speechOnsetMs: Double?
    private var didEmitStopForPlaybackTurn: Bool = false
    private var lastEvalNowMs: Double?

    public init(config: TwoTierBargeInConfig = TwoTierBargeInConfig()) {
        self.config = config
    }

    public mutating func reset() {
        tierADuckActive = false
        tierAConsecutiveCount = 0
        tierAUnadvancedAccumMs = 0
        tierAReleaseHoldAccumMs = 0
        tierBSustainedAccumMs = 0
        speechOnsetMs = nil
        didEmitStopForPlaybackTurn = false
        lastEvalNowMs = nil
    }

    public mutating func evaluate(
        sileroSpeechProb: Double?,
        vadChunkAdvanced: Bool,
        frameDurationMs: Double,
        nowMs: Double,
        isSpeakerPlaybackActive: Bool,
        isVpioConverged: Bool,
        playbackElapsedMs: Double,
        simultaneousMode: Bool,
        turnMode: String
    ) -> TwoTierBargeInUpdate {
        if !isSpeakerPlaybackActive {
            let wasDucking = tierADuckActive
            reset()
            if wasDucking {
                return TwoTierBargeInUpdate(
                    targetDuckGain: 1.0,
                    rampMs: config.tierAReleaseMs,
                    tierADuckActive: false,
                    tierADuckJustEngaged: false,
                    speechOnsetMs: nil,
                    shouldStopPlayback: false,
                    stopReason: nil
                )
            }
            return TwoTierBargeInUpdate(
                targetDuckGain: 1.0,
                rampMs: 0.0,
                tierADuckActive: false,
                tierADuckJustEngaged: false,
                speechOnsetMs: nil,
                shouldStopPlayback: false,
                stopReason: nil
            )
        }

        // Cold-start VPIO guard: ignore local VAD triggers until converged or 200 ms elapsed.
        if !isVpioConverged && playbackElapsedMs < config.coldStartGuardMs {
            tierAConsecutiveCount = 0
            tierAUnadvancedAccumMs = 0
            tierAReleaseHoldAccumMs = 0
            tierBSustainedAccumMs = 0
            if !tierADuckActive {
                speechOnsetMs = nil
            }
            lastEvalNowMs = nowMs
            return TwoTierBargeInUpdate(
                targetDuckGain: tierADuckActive ? config.tierADuckGain : 1.0,
                rampMs: 0.0,
                tierADuckActive: tierADuckActive,
                tierADuckJustEngaged: false,
                speechOnsetMs: tierADuckActive ? speechOnsetMs : nil,
                shouldStopPlayback: false,
                stopReason: nil
            )
        }

        let duration = (frameDurationMs.isFinite && frameDurationMs > 0) ? frameDurationMs : 0
        var effectiveDuration = duration
        if effectiveDuration == 0, let last = lastEvalNowMs,
           nowMs.isFinite, last.isFinite, nowMs > last {
            effectiveDuration = nowMs - last
        }
        lastEvalNowMs = nowMs.isFinite ? nowMs : lastEvalNowMs

        var targetGain: Float = tierADuckActive ? config.tierADuckGain : 1.0
        var rampMs: Double = 0.0
        var justEngaged = false

        // Tier A: Fast Reversible Ducking.
        let qualifiesTierA: Bool
        if let prob = sileroSpeechProb, prob.isFinite {
            qualifiesTierA = prob >= config.tierAProbThreshold
        } else {
            qualifiesTierA = false
        }
        let belowReleaseThreshold: Bool
        if let prob = sileroSpeechProb, prob.isFinite {
            belowReleaseThreshold = prob < config.tierAReleaseProbThreshold
        } else {
            belowReleaseThreshold = true
        }

        if qualifiesTierA {
            if speechOnsetMs == nil {
                speechOnsetMs = nowMs
            }
            tierAReleaseHoldAccumMs = 0

            if vadChunkAdvanced {
                tierAConsecutiveCount += 1
                tierAUnadvancedAccumMs = 0
            } else {
                tierAUnadvancedAccumMs += effectiveDuration
                let chunkMs = 32.0
                while tierAUnadvancedAccumMs >= chunkMs {
                    tierAConsecutiveCount += 1
                    tierAUnadvancedAccumMs -= chunkMs
                }
            }

            if tierADuckActive {
                targetGain = config.tierADuckGain
                rampMs = 0.0
            } else if tierAConsecutiveCount >= max(1, config.tierAConsecutiveChunks) {
                tierADuckActive = true
                justEngaged = true
                targetGain = config.tierADuckGain
                rampMs = config.tierAAttackMs
                tierAReleaseHoldAccumMs = 0
            } else {
                targetGain = 1.0
                rampMs = 0.0
            }
        } else {
            tierAConsecutiveCount = 0
            tierAUnadvancedAccumMs = 0

            if tierADuckActive {
                if belowReleaseThreshold {
                    tierAReleaseHoldAccumMs += effectiveDuration
                    if tierAReleaseHoldAccumMs >= config.tierAReleaseHoldMs {
                        tierADuckActive = false
                        tierAReleaseHoldAccumMs = 0
                        speechOnsetMs = nil
                        targetGain = 1.0
                        rampMs = config.tierAReleaseMs
                    } else {
                        targetGain = config.tierADuckGain
                        rampMs = 0.0
                    }
                } else {
                    // Hysteresis band between release and engage thresholds: keep ducking.
                    tierAReleaseHoldAccumMs = 0
                    targetGain = config.tierADuckGain
                    rampMs = 0.0
                }
            } else {
                tierAReleaseHoldAccumMs = 0
                speechOnsetMs = nil
                targetGain = 1.0
                rampMs = 0.0
            }
        }

        // Tier B: Confirmed Barge-In Stop (Auto Live, non-Simultaneous only).
        var shouldStopPlayback = false
        var stopReason: TwoTierBargeInStopReason?
        let tierBAllowed = turnMode == "auto" && !simultaneousMode && isSpeakerPlaybackActive
        if tierBAllowed {
            let qualifiesTierB: Bool
            if let prob = sileroSpeechProb, prob.isFinite {
                qualifiesTierB = prob >= config.tierBProbThreshold
            } else {
                qualifiesTierB = false
            }
            if qualifiesTierB {
                tierBSustainedAccumMs += effectiveDuration
                if tierBSustainedAccumMs >= config.tierBSustainedMs && !didEmitStopForPlaybackTurn {
                    didEmitStopForPlaybackTurn = true
                    shouldStopPlayback = true
                    stopReason = .sustainedLocalVad
                }
            } else {
                tierBSustainedAccumMs = 0
            }
        } else {
            tierBSustainedAccumMs = 0
        }

        return TwoTierBargeInUpdate(
            targetDuckGain: targetGain,
            rampMs: rampMs,
            tierADuckActive: tierADuckActive,
            tierADuckJustEngaged: justEngaged,
            speechOnsetMs: speechOnsetMs,
            shouldStopPlayback: shouldStopPlayback,
            stopReason: stopReason
        )
    }

    public mutating func onNonEchoProvisionalUserTokens(
        nowMs: Double,
        isSpeakerPlaybackActive: Bool,
        simultaneousMode: Bool,
        turnMode: String
    ) -> TwoTierBargeInUpdate {
        _ = nowMs
        let baseGain: Float = tierADuckActive ? config.tierADuckGain : 1.0
        guard isSpeakerPlaybackActive else {
            didEmitStopForPlaybackTurn = false
            return TwoTierBargeInUpdate(
                targetDuckGain: baseGain,
                rampMs: 0.0,
                tierADuckActive: tierADuckActive,
                tierADuckJustEngaged: false,
                speechOnsetMs: speechOnsetMs,
                shouldStopPlayback: false,
                stopReason: nil
            )
        }

        let allowed = turnMode == "auto" && !simultaneousMode
        var shouldStop = false
        var stopReason: TwoTierBargeInStopReason?
        if allowed && !didEmitStopForPlaybackTurn {
            didEmitStopForPlaybackTurn = true
            shouldStop = true
            stopReason = .sonioxProvisionalTokens
        }

        return TwoTierBargeInUpdate(
            targetDuckGain: baseGain,
            rampMs: 0.0,
            tierADuckActive: tierADuckActive,
            tierADuckJustEngaged: false,
            speechOnsetMs: speechOnsetMs,
            shouldStopPlayback: shouldStop,
            stopReason: stopReason
        )
    }
}
