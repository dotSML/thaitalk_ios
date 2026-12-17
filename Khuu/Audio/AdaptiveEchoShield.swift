import Foundation
import os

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
public final class AdaptiveEchoShield: Sendable {
    public static let decayMinDefaultMs: Double = 360
    public static let decayMaxDefaultMs: Double = 920
    public static let decayQuietMs: Double = 60
    /// Post-drain residual echo gate window for half-duplex / external-replay playback.
    public static let postPlaybackGateDefaultMs: Double = 360

    private struct State: Sendable {
        var quietMsAfterPlayback: Double = 0
        var wasShielded: Bool = false
        var clearedPlaybackEndedAtMs: Double = 0
        var lastPlaybackEndedAtMs: Double = 0
        var decayMinMs: Double = AdaptiveEchoShield.decayMinDefaultMs
        var decayMaxMs: Double = AdaptiveEchoShield.decayMaxDefaultMs
    }

    private let lock = OSAllocatedUnfairLock(initialState: State())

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
        return turnMode == "auto" && (sessionModel.hasPrefix("soniox-") || sessionModel.hasPrefix("soniox_"))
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
        let finalMin = nextMin
        let finalMax = nextMax
        lock.withLock { state in
            state.decayMinMs = finalMin
            state.decayMaxMs = finalMax
        }
    }

    public func reset() {
        lock.withLock { state in
            state.quietMsAfterPlayback = 0
            state.wasShielded = false
            state.clearedPlaybackEndedAtMs = 0
            state.lastPlaybackEndedAtMs = 0
        }
    }

    /// Immediately disarms any stale post-playback gate when fresh TTS audio arrives.
    /// Marks the last observed playback end as cleared so the same stale timestamp
    /// cannot re-arm the decay tail on the next capture frame.
    public func disarmPostPlaybackGate(playbackEndedAtMs: Double? = nil) {
        lock.withLock { state in
            let observed = playbackEndedAtMs ?? state.lastPlaybackEndedAtMs
            state.quietMsAfterPlayback = 0
            state.wasShielded = false
            state.clearedPlaybackEndedAtMs = max(
                state.clearedPlaybackEndedAtMs,
                observed.isFinite ? observed : 0
            )
        }
    }

    public func evaluate(_ input: EchoShieldInput) -> EchoShieldDecision {
        lock.withLock { state in
            let nowMs = input.nowMs.isFinite ? input.nowMs : 0
            let frameRms = input.frameRms.isFinite ? input.frameRms : 0
            let noiseFloor = (input.noiseFloor.isFinite && input.noiseFloor >= 0) ? input.noiseFloor : 0.005
            let forcedHoldUntilMs = input.forcedHoldUntilMs.isFinite ? input.forcedHoldUntilMs : 0
            let modelRespondingAtMs = input.modelRespondingAtMs.isFinite ? input.modelRespondingAtMs : 0
            let playbackEndedAt = input.fullDuplex
                ? (input.externalPlaybackEndedAtMs.isFinite ? input.externalPlaybackEndedAtMs : 0)
                : max(
                    input.playbackEndedAtMs.isFinite ? input.playbackEndedAtMs : 0,
                    input.externalPlaybackEndedAtMs.isFinite ? input.externalPlaybackEndedAtMs : 0
                )
            let safeFrameDurationMs = (input.frameDurationMs.isFinite && input.frameDurationMs > 0) ? input.frameDurationMs : 20.0
            let decayMinMs = state.decayMinMs.isFinite ? max(0, state.decayMinMs) : Self.decayMinDefaultMs
            let decayMaxMs = state.decayMaxMs.isFinite ? max(decayMinMs, state.decayMaxMs) : Self.decayMaxDefaultMs
            if playbackEndedAt.isFinite && playbackEndedAt > 0 {
                state.lastPlaybackEndedAtMs = playbackEndedAt
            }

            if input.turnMode == "manual" {
                state.quietMsAfterPlayback = 0
                state.wasShielded = false
                return EchoShieldDecision(shielded: false, reason: .open, justReopened: false)
            }

            let modelRespondingStillActive =
                !input.fullDuplex &&
                !input.voiceOutputMuted &&
                input.modelResponding &&
                (nowMs - modelRespondingAtMs) < 4000.0

            let hasActivePlayback =
                modelRespondingStillActive ||
                (!input.fullDuplex && input.activeLiveSourcesCount > 0) ||
                input.isExternalPlaybackActive

            if hasActivePlayback {
                state.quietMsAfterPlayback = 0
                state.wasShielded = true
                return EchoShieldDecision(shielded: true, reason: .activePlayback, justReopened: false)
            }

            if nowMs < forcedHoldUntilMs {
                state.quietMsAfterPlayback = 0
                state.wasShielded = true
                return EchoShieldDecision(shielded: true, reason: .decayTail, justReopened: false)
            }

            if playbackEndedAt > 0 && playbackEndedAt != state.clearedPlaybackEndedAtMs {
                let elapsed = nowMs - playbackEndedAt
                if elapsed < decayMinMs {
                    state.quietMsAfterPlayback = 0
                    state.wasShielded = true
                    return EchoShieldDecision(shielded: true, reason: .decayTail, justReopened: false)
                }

                if elapsed < decayMaxMs {
                    let settledThreshold = max(noiseFloor * 1.65, 0.01)
                    if frameRms <= settledThreshold {
                        state.quietMsAfterPlayback += safeFrameDurationMs
                    } else {
                        state.quietMsAfterPlayback = 0
                    }

                    if state.quietMsAfterPlayback < Self.decayQuietMs {
                        state.wasShielded = true
                        return EchoShieldDecision(shielded: true, reason: .decayTail, justReopened: false)
                    }
                }

                state.clearedPlaybackEndedAtMs = playbackEndedAt
                state.quietMsAfterPlayback = 0
            }

            let justReopened = state.wasShielded
            state.wasShielded = false
            return EchoShieldDecision(shielded: false, reason: .open, justReopened: justReopened)
        }
    }
}
