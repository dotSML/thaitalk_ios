import Foundation

public struct AdaptiveEchoShieldConfig: Sendable, Equatable {
    public var decayMinMs: Double?
    public var decayMaxMs: Double?

    public init(decayMinMs: Double? = nil, decayMaxMs: Double? = nil) {
        self.decayMinMs = decayMinMs
        self.decayMaxMs = decayMaxMs
    }
}

public enum EchoShieldReason: String, Sendable, Equatable {
    case activePlayback = "active-playback"
    case decayTail = "decay-tail"
    case open
}

public struct EchoShieldInput: Sendable {
    public let nowMs: Double
    public let turnMode: String // "auto" or "manual"
    public let voiceOutputMuted: Bool
    public let modelResponding: Bool
    public let modelRespondingAtMs: Double
    public let activeLiveSourcesCount: Int
    public let isExternalPlaybackActive: Bool
    public let playbackEndedAtMs: Double
    public let forcedHoldUntilMs: Double
    public let frameRms: Double
    public let noiseFloor: Double
    public let frameDurationMs: Double
    public let fullDuplex: Bool
    public let externalPlaybackEndedAtMs: Double

    public init(
        nowMs: Double,
        turnMode: String,
        voiceOutputMuted: Bool,
        modelResponding: Bool,
        modelRespondingAtMs: Double,
        activeLiveSourcesCount: Int,
        isExternalPlaybackActive: Bool,
        playbackEndedAtMs: Double,
        forcedHoldUntilMs: Double,
        frameRms: Double,
        noiseFloor: Double,
        frameDurationMs: Double = 20,
        fullDuplex: Bool = false,
        externalPlaybackEndedAtMs: Double = 0
    ) {
        self.nowMs = nowMs
        self.turnMode = turnMode
        self.voiceOutputMuted = voiceOutputMuted
        self.modelResponding = modelResponding
        self.modelRespondingAtMs = modelRespondingAtMs
        self.activeLiveSourcesCount = activeLiveSourcesCount
        self.isExternalPlaybackActive = isExternalPlaybackActive
        self.playbackEndedAtMs = playbackEndedAtMs
        self.forcedHoldUntilMs = forcedHoldUntilMs
        self.frameRms = frameRms
        self.noiseFloor = noiseFloor
        self.frameDurationMs = frameDurationMs
        self.fullDuplex = fullDuplex
        self.externalPlaybackEndedAtMs = externalPlaybackEndedAtMs
    }
}

public struct EchoShieldDecision: Sendable, Equatable {
    public let shielded: Bool
    public let reason: EchoShieldReason
    public let justReopened: Bool
}

/// Adaptive post-playback acoustic echo shield matching `src/utils/echoShieldLogic.ts`.
public final class AdaptiveEchoShield: @unchecked Sendable {
    public static let decayMinDefaultMs: Double = 360
    public static let decayMaxDefaultMs: Double = 920
    public static let decayQuietMs: Double = 60

    private var quietMsAfterPlayback: Double = 0
    private var wasShielded: Bool = false
    private var clearedPlaybackEndedAtMs: Double = 0
    private var decayMinMs: Double = decayMinDefaultMs
    private var decayMaxMs: Double = decayMaxDefaultMs

    public init(initialConfig: AdaptiveEchoShieldConfig? = nil) {
        if let initialConfig {
            updateConfig(initialConfig)
        }
    }

    public static func isFullDuplexLiveSession(
        turnMode: String,
        sessionModel: String,
        aecActive: Bool = true,
        runtimeEchoLeak: Bool = false,
        duplexMode: String = "auto"
    ) -> Bool {
        if duplexMode == "half-duplex" { return false }
        if duplexMode == "full-duplex" { return turnMode == "auto" }
        if !aecActive || runtimeEchoLeak { return false }
        return turnMode == "auto" && sessionModel.hasPrefix("soniox-")
    }

    public func updateConfig(_ config: AdaptiveEchoShieldConfig?) {
        let hasMin = config?.decayMinMs.map { $0.isFinite && $0 >= 0 } ?? false
        let hasMax = config?.decayMaxMs.map { $0.isFinite && $0 >= 0 } ?? false
        var nextMin = hasMin ? (config?.decayMinMs ?? Self.decayMinDefaultMs) : Self.decayMinDefaultMs
        var nextMax = hasMax ? (config?.decayMaxMs ?? Self.decayMaxDefaultMs) : Self.decayMaxDefaultMs

        if nextMax < nextMin {
            if hasMax && !hasMin {
                nextMin = nextMax
            } else {
                nextMax = nextMin
            }
        }
        decayMinMs = nextMin
        decayMaxMs = nextMax
    }

    public func reset() {
        quietMsAfterPlayback = 0
        wasShielded = false
        clearedPlaybackEndedAtMs = 0
    }

    public func evaluate(_ input: EchoShieldInput) -> EchoShieldDecision {
        let safeFrameDurationMs = (input.frameDurationMs.isFinite && input.frameDurationMs > 0) ? input.frameDurationMs : 20.0
        let playbackEndedAt = input.fullDuplex ? input.externalPlaybackEndedAtMs : input.playbackEndedAtMs

        if input.turnMode == "manual" {
            quietMsAfterPlayback = 0
            wasShielded = false
            return EchoShieldDecision(shielded: false, reason: .open, justReopened: false)
        }

        let modelRespondingStillActive =
            !input.fullDuplex &&
            !input.voiceOutputMuted &&
            input.modelResponding &&
            (input.nowMs - input.modelRespondingAtMs) < 4000.0

        let hasActivePlayback =
            modelRespondingStillActive ||
            (!input.fullDuplex && input.activeLiveSourcesCount > 0) ||
            input.isExternalPlaybackActive

        if hasActivePlayback {
            quietMsAfterPlayback = 0
            wasShielded = true
            return EchoShieldDecision(shielded: true, reason: .activePlayback, justReopened: false)
        }

        if input.nowMs < input.forcedHoldUntilMs {
            quietMsAfterPlayback = 0
            wasShielded = true
            return EchoShieldDecision(shielded: true, reason: .decayTail, justReopened: false)
        }

        if playbackEndedAt > 0 && playbackEndedAt != clearedPlaybackEndedAtMs {
            let elapsed = input.nowMs - playbackEndedAt
            if elapsed < decayMinMs {
                quietMsAfterPlayback = 0
                wasShielded = true
                return EchoShieldDecision(shielded: true, reason: .decayTail, justReopened: false)
            }

            if elapsed < decayMaxMs {
                let settledThreshold = max(input.noiseFloor * 1.65, 0.01)
                if input.frameRms <= settledThreshold {
                    quietMsAfterPlayback += safeFrameDurationMs
                } else {
                    quietMsAfterPlayback = 0
                }

                if quietMsAfterPlayback < Self.decayQuietMs {
                    wasShielded = true
                    return EchoShieldDecision(shielded: true, reason: .decayTail, justReopened: false)
                }
            }

            clearedPlaybackEndedAtMs = playbackEndedAt
            quietMsAfterPlayback = 0
        }

        let justReopened = wasShielded
        wasShielded = false
        return EchoShieldDecision(shielded: false, reason: .open, justReopened: justReopened)
    }
}
