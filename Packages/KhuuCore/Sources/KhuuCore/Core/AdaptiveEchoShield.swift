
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
    /// True when the current output route is acoustically isolated in earbuds/headphones so
    /// speaker playback can never leak into the microphone (never shield the user's own voice).
    public let outputIsolated: Bool
    /// Real hardware AEC confirmation for full-duplex sessions. Full-duplex suppression of
    /// forced holds / external playback requires AEC to actually be active.
    public let aecConfirmedOn: Bool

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
        externalPlaybackEndedAtMs: Double = 0,
        outputIsolated: Bool = false,
        aecConfirmedOn: Bool = false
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
        self.outputIsolated = outputIsolated
        self.aecConfirmedOn = aecConfirmedOn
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
    /// Route-widened decay floor used for Bluetooth / external playback routes.
    public static let routeWidenedDecayMinDefaultMs: Double = 540
    /// Widened default decay floor used when hardware AEC is not confirmed.
    public static let nonAecDecayMinDefaultMs: Double = 550
    /// Route-widened non-AEC decay floor used for Bluetooth / external playback routes.
    public static let routeWidenedNonAecDecayMinDefaultMs: Double = 680
    public static let decayMaxDefaultMs: Double = 920
    public static let decayQuietMs: Double = 60
    /// Post-drain residual echo gate window for half-duplex / external-replay playback.
    public static let postPlaybackGateDefaultMs: Double = 360
    /// Gentler default decay floor when VPIO hardware AEC is confirmed, so fast Thai
    /// partner replies are not masked for the full half-duplex decay window.
    private static let aecConfirmedDecayMinMs: Double = 220
    /// Route-widened AEC decay floor for Bluetooth / external playback routes.
    private static let aecWidenedConfirmedDecayMinMs: Double = 320
    private static let aecClearSpeechMinElapsedMs: Double = 160
    private static let aecWidenedClearSpeechMinElapsedMs: Double = 200
    private static let aecClearSpeechMinRms: Double = 0.030
    private static let aecClearSpeechNoiseMultiplier: Double = 4.5
    private static let defaultDecayMinToleranceMs: Double = 0.5

    private enum ShieldCause: Equatable, Sendable {
        case activePlayback
        case forcedHold
        case decayTail(quietMsAfterPlayback: Double)

        var quietMsAfterPlayback: Double {
            if case .decayTail(let quietMs) = self { return quietMs }
            return 0
        }
    }

    private enum ShieldPhase: Equatable, Sendable {
        case open(
            lastPlaybackEndedAtMs: Double,
            clearedPlaybackEndedAtMs: Double,
            quietMsAfterPlayback: Double
        )
        case shielded(
            cause: ShieldCause,
            lastPlaybackEndedAtMs: Double,
            clearedPlaybackEndedAtMs: Double
        )
        case postPlaybackDisarmed(
            lastPlaybackEndedAtMs: Double,
            clearedPlaybackEndedAtMs: Double
        )

        var lastPlaybackEndedAtMs: Double {
            switch self {
            case .open(let last, _, _),
                 .shielded(_, let last, _),
                 .postPlaybackDisarmed(let last, _):
                return last
            }
        }

        var clearedPlaybackEndedAtMs: Double {
            switch self {
            case .open(_, let cleared, _),
                 .shielded(_, _, let cleared),
                 .postPlaybackDisarmed(_, let cleared):
                return cleared
            }
        }

        var quietMsAfterPlayback: Double {
            switch self {
            case .open(_, _, let quiet):
                return quiet
            case .shielded(let cause, _, _):
                return cause.quietMsAfterPlayback
            case .postPlaybackDisarmed:
                return 0
            }
        }

        var wasShielded: Bool {
            if case .shielded = self { return true }
            return false
        }
    }

    private struct State: Sendable {
        var phase: ShieldPhase = .open(
            lastPlaybackEndedAtMs: 0,
            clearedPlaybackEndedAtMs: 0,
            quietMsAfterPlayback: 0
        )
        var decayMinMs: Double = AdaptiveEchoShield.decayMinDefaultMs
        var decayMaxMs: Double = AdaptiveEchoShield.decayMaxDefaultMs
        var hasCustomDecayMin: Bool = false
        var isRouteWidenedDefault: Bool = false
    }

    private static let defaultNoiseFloor = 0.005
    private static let defaultFrameDurationMs = 20.0
    private static let modelRespondingActiveWindowMs = 4000.0
    private static let settledNoiseFloorMultiplier = 1.65
    private static let minimumSettledThreshold = 0.0055

    private struct NormalizedInput {
        let nowMs: Double
        let frameRms: Double
        let noiseFloor: Double
        let forcedHoldUntilMs: Double
        let modelRespondingAtMs: Double
        let playbackEndedAt: Double
        let safeFrameDurationMs: Double
        let decayMinMs: Double
        let decayMaxMs: Double
        let usesDefaultDecayMin: Bool
        let usesRouteWidenedDefaultDecayMin: Bool
    }

    private let lock = KhuuStateLock(initialState: State())

    private static func normalize(_ input: EchoShieldInput, state: State) -> NormalizedInput {
        let nowMs = input.nowMs.isFinite ? input.nowMs : 0
        let frameRms = input.frameRms.isFinite ? input.frameRms : 0
        let noiseFloor = (input.noiseFloor.isFinite && input.noiseFloor >= 0) ? input.noiseFloor : defaultNoiseFloor
        let forcedHoldUntilMs = input.forcedHoldUntilMs.isFinite ? input.forcedHoldUntilMs : 0
        let modelRespondingAtMs = input.modelRespondingAtMs.isFinite ? input.modelRespondingAtMs : 0
        let playbackEndedAt = input.fullDuplex
            ? (input.externalPlaybackEndedAtMs.isFinite ? input.externalPlaybackEndedAtMs : 0)
            : max(
                input.playbackEndedAtMs.isFinite ? input.playbackEndedAtMs : 0,
                input.externalPlaybackEndedAtMs.isFinite ? input.externalPlaybackEndedAtMs : 0
            )
        let safeFrameDurationMs = (input.frameDurationMs.isFinite && input.frameDurationMs > 0) ? input.frameDurationMs : defaultFrameDurationMs
        let decayMinMs = state.decayMinMs.isFinite ? max(0, state.decayMinMs) : decayMinDefaultMs
        let decayMaxMs = state.decayMaxMs.isFinite ? max(decayMinMs, state.decayMaxMs) : decayMaxDefaultMs
        return NormalizedInput(
            nowMs: nowMs,
            frameRms: frameRms,
            noiseFloor: noiseFloor,
            forcedHoldUntilMs: forcedHoldUntilMs,
            modelRespondingAtMs: modelRespondingAtMs,
            playbackEndedAt: playbackEndedAt,
            safeFrameDurationMs: safeFrameDurationMs,
            decayMinMs: decayMinMs,
            decayMaxMs: decayMaxMs,
            usesDefaultDecayMin: !state.hasCustomDecayMin,
            usesRouteWidenedDefaultDecayMin: state.isRouteWidenedDefault
        )
    }

    private static func shieldedDecision(reason: EchoShieldReason) -> EchoShieldDecision {
        EchoShieldDecision(shielded: true, reason: reason, justReopened: false)
    }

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
        let explicitMin = config?.decayMinMs
        let hasMin = explicitMin.map { $0.isFinite && $0 >= 0 } ?? false
        let hasMax = config?.decayMaxMs.map { $0.isFinite && $0 >= 0 } ?? false
        var nextMin = hasMin ? (explicitMin ?? Self.decayMinDefaultMs) : Self.decayMinDefaultMs
        var nextMax = hasMax ? (config?.decayMaxMs ?? Self.decayMaxDefaultMs) : Self.decayMaxDefaultMs

        if nextMax < nextMin {
            if hasMax && !hasMin {
                nextMin = nextMax
            } else {
                nextMax = nextMin
            }
        }

        // Production callers pass the standard (360 ms) or route-widened (540 ms) default
        // through `decayMinMs`, so only genuinely different values count as custom overrides.
        // Otherwise non-AEC widening, AEC-confirmed fast floors, and clear-loud-speech
        // bypasses stay active. Classify on the reconciled final minimum so a max-only
        // override that lowers the floor is treated as a genuine custom value.
        let finalMin = nextMin
        let finalMax = nextMax
        let matchesStandardDefault =
            abs(finalMin - Self.decayMinDefaultMs) <= Self.defaultDecayMinToleranceMs
        let matchesRouteWidenedDefault =
            abs(finalMin - Self.routeWidenedDecayMinDefaultMs) <= Self.defaultDecayMinToleranceMs
        let hasCustomMin = !matchesStandardDefault && !matchesRouteWidenedDefault
        lock.withLock { state in
            state.decayMinMs = finalMin
            state.decayMaxMs = finalMax
            state.hasCustomDecayMin = hasCustomMin
            state.isRouteWidenedDefault = matchesRouteWidenedDefault
        }
    }

    public func reset() {
        lock.withLock { state in
            state.phase = .open(
                lastPlaybackEndedAtMs: 0,
                clearedPlaybackEndedAtMs: 0,
                quietMsAfterPlayback: 0
            )
        }
    }

    /// Immediately disarms any stale post-playback gate when fresh TTS audio arrives.
    /// Marks the last observed playback end as cleared so the same stale timestamp
    /// cannot re-arm the decay tail on the next capture frame.
    public func disarmPostPlaybackGate(playbackEndedAtMs: Double? = nil) {
        lock.withLock { state in
            let observed = playbackEndedAtMs ?? state.phase.lastPlaybackEndedAtMs
            let clearedThroughMs = max(
                state.phase.clearedPlaybackEndedAtMs,
                observed.isFinite ? observed : 0
            )
            state.phase = .postPlaybackDisarmed(
                lastPlaybackEndedAtMs: state.phase.lastPlaybackEndedAtMs,
                clearedPlaybackEndedAtMs: clearedThroughMs
            )
        }
    }

    public func evaluate(_ input: EchoShieldInput) -> EchoShieldDecision {
        lock.withLock { state in
            let normalized = Self.normalize(input, state: state)
            let nowMs = normalized.nowMs
            let frameRms = normalized.frameRms
            let noiseFloor = normalized.noiseFloor
            let forcedHoldUntilMs = normalized.forcedHoldUntilMs
            let modelRespondingAtMs = normalized.modelRespondingAtMs
            let playbackEndedAt = normalized.playbackEndedAt
            let safeFrameDurationMs = normalized.safeFrameDurationMs
            let decayMinMs = normalized.decayMinMs
            let decayMaxMs = normalized.decayMaxMs
            let aecDefaultProtection = input.aecConfirmedOn && normalized.usesDefaultDecayMin
            let aecConfirmedFloorMs = normalized.usesRouteWidenedDefaultDecayMin
                ? Self.aecWidenedConfirmedDecayMinMs
                : Self.aecConfirmedDecayMinMs
            let aecClearSpeechMinElapsedMs = normalized.usesRouteWidenedDefaultDecayMin
                ? Self.aecWidenedClearSpeechMinElapsedMs
                : Self.aecClearSpeechMinElapsedMs
            let effectiveDecayMinMs: Double
            if normalized.usesDefaultDecayMin {
                if input.aecConfirmedOn {
                    effectiveDecayMinMs = min(decayMinMs, aecConfirmedFloorMs)
                } else {
                    effectiveDecayMinMs = normalized.usesRouteWidenedDefaultDecayMin
                        ? Self.routeWidenedNonAecDecayMinDefaultMs
                        : Self.nonAecDecayMinDefaultMs
                }
            } else {
                effectiveDecayMinMs = decayMinMs
            }

            let currentPhase = state.phase
            let wasShielded = currentPhase.wasShielded

            // Isolated headphones/earbuds can never acoustically leak speaker audio into the
            // microphone, so never shield the wearer's own speech.
            if input.outputIsolated {
                let clearedPlaybackEndedAtMs = max(
                    currentPhase.clearedPlaybackEndedAtMs,
                    currentPhase.lastPlaybackEndedAtMs
                )
                state.phase = .open(
                    lastPlaybackEndedAtMs: currentPhase.lastPlaybackEndedAtMs,
                    clearedPlaybackEndedAtMs: clearedPlaybackEndedAtMs,
                    quietMsAfterPlayback: 0
                )
                return EchoShieldDecision(shielded: false, reason: .open, justReopened: false)
            }

            var lastPlaybackEndedAtMs = currentPhase.lastPlaybackEndedAtMs
            var clearedPlaybackEndedAtMs = currentPhase.clearedPlaybackEndedAtMs
            var quietMsAfterPlayback = currentPhase.quietMsAfterPlayback

            if playbackEndedAt.isFinite && playbackEndedAt > 0 {
                lastPlaybackEndedAtMs = playbackEndedAt
            }

            if input.turnMode == "manual" {
                state.phase = .open(
                    lastPlaybackEndedAtMs: lastPlaybackEndedAtMs,
                    clearedPlaybackEndedAtMs: clearedPlaybackEndedAtMs,
                    quietMsAfterPlayback: 0
                )
                return EchoShieldDecision(shielded: false, reason: .open, justReopened: false)
            }

            let modelRespondingStillActive =
                !input.fullDuplex &&
                !input.voiceOutputMuted &&
                input.modelResponding &&
                (nowMs - modelRespondingAtMs) < Self.modelRespondingActiveWindowMs

            // Full-duplex with confirmed hardware AEC acoustically cancels playback echo, so
            // external playback and forced holds are ignored (half-duplex / unconfirmed AEC
            // paths keep guarding them so no interrupting speech is lost).
            let fullDuplexAecActive = input.fullDuplex && input.aecConfirmedOn

            // voiceOutputMuted silences the TTS output entirely, so active live sources must
            // not keep the shield engaged either.
            let hasActivePlayback =
                modelRespondingStillActive
                || (!input.voiceOutputMuted && !input.fullDuplex && input.activeLiveSourcesCount > 0)
                || ((!input.fullDuplex || !fullDuplexAecActive) && input.isExternalPlaybackActive)

            if hasActivePlayback {
                state.phase = .shielded(
                    cause: .activePlayback,
                    lastPlaybackEndedAtMs: lastPlaybackEndedAtMs,
                    clearedPlaybackEndedAtMs: clearedPlaybackEndedAtMs
                )
                return EchoShieldDecision(shielded: true, reason: .activePlayback, justReopened: false)
            }

            // Full-duplex with confirmed hardware AEC ignores forced holds so barge-in speech
            // is never dropped mid-turn; half-duplex / unconfirmed AEC still honors them.
            if nowMs < forcedHoldUntilMs && !fullDuplexAecActive {
                state.phase = .shielded(
                    cause: .forcedHold,
                    lastPlaybackEndedAtMs: lastPlaybackEndedAtMs,
                    clearedPlaybackEndedAtMs: clearedPlaybackEndedAtMs
                )
                return Self.shieldedDecision(reason: EchoShieldReason.decayTail)
            }

            if playbackEndedAt > 0 && playbackEndedAt > clearedPlaybackEndedAtMs {
                let elapsed = nowMs - playbackEndedAt
                let aecClearLoudSpeech = aecDefaultProtection
                    && elapsed >= aecClearSpeechMinElapsedMs
                    && frameRms >= max(
                        Self.aecClearSpeechMinRms,
                        noiseFloor * Self.aecClearSpeechNoiseMultiplier
                    )
                if elapsed < effectiveDecayMinMs && !aecClearLoudSpeech {
                    state.phase = .shielded(
                        cause: .decayTail(quietMsAfterPlayback: 0),
                        lastPlaybackEndedAtMs: lastPlaybackEndedAtMs,
                        clearedPlaybackEndedAtMs: clearedPlaybackEndedAtMs
                    )
                    return Self.shieldedDecision(reason: EchoShieldReason.decayTail)
                }

                if !aecClearLoudSpeech && elapsed < decayMaxMs {
                    let settledThreshold = max(noiseFloor * Self.settledNoiseFloorMultiplier, Self.minimumSettledThreshold)
                    if frameRms <= settledThreshold {
                        quietMsAfterPlayback += safeFrameDurationMs
                    } else {
                        quietMsAfterPlayback = 0
                    }

                    if quietMsAfterPlayback < Self.decayQuietMs {
                        state.phase = .shielded(
                            cause: .decayTail(quietMsAfterPlayback: quietMsAfterPlayback),
                            lastPlaybackEndedAtMs: lastPlaybackEndedAtMs,
                            clearedPlaybackEndedAtMs: clearedPlaybackEndedAtMs
                        )
                        return Self.shieldedDecision(reason: EchoShieldReason.decayTail)
                    }
                }

                clearedPlaybackEndedAtMs = playbackEndedAt
                quietMsAfterPlayback = 0
            }

            state.phase = .open(
                lastPlaybackEndedAtMs: lastPlaybackEndedAtMs,
                clearedPlaybackEndedAtMs: clearedPlaybackEndedAtMs,
                quietMsAfterPlayback: quietMsAfterPlayback
            )
            return EchoShieldDecision(shielded: false, reason: .open, justReopened: wasShielded)
        }
    }
}
