import Foundation

public struct StreamWatchdogDecision: Sendable, Equatable {
    public var stalled: Bool
    public var stallStateChanged: Bool
    public var shouldForceReconnect: Bool

    public init(stalled: Bool, stallStateChanged: Bool, shouldForceReconnect: Bool) {
        self.stalled = stalled
        self.stallStateChanged = stallStateChanged
        self.shouldForceReconnect = shouldForceReconnect
    }
}

/// Decision for the connection-level half-open socket watchdog. Valid inbound frames
/// (including pongs or queued TTS audio) refresh `lastInboundAtMs`; malformed frames must
/// never call the refresh path.
public struct SocketLivenessDecision: Sendable, Equatable {
    public var stale: Bool
    public var staleStateChanged: Bool
    public var shouldForceReconnect: Bool

    public init(stale: Bool, staleStateChanged: Bool, shouldForceReconnect: Bool) {
        self.stale = stale
        self.staleStateChanged = staleStateChanged
        self.shouldForceReconnect = shouldForceReconnect
    }
}

/// Pure stream-stall watchdog state machine extracted from `ConversationViewModel`.
public struct LiveStreamWatchdog: Sendable, Equatable {
    public var lastServerFrameAtMs: Double = 0
    public var awaitingServerSinceMs: Double?
    public var stallFirstObservedAtMs: Double?
    public var didForceReconnectForStall: Bool = false
    public var isStreamStalled: Bool = false
    public var stallThresholdMs: Double = 6_000
    public var forceReconnectAfterMs: Double = 15_000

    /// Connection-level liveness tracking (independent of translation stall expectations).
    public var lastInboundAtMs: Double = 0
    public var isSocketStale: Bool = false
    public var didForceReconnectForSocketStale: Bool = false
    public var socketStaleThresholdMs: Double = 35_000

    public init() {}

    private static func resolvedNowMs(_ nowMs: Double) -> Double {
        nowMs.isFinite ? nowMs : KhuuTiming.monotonicNowMs
    }

    public mutating func reset() {
        lastServerFrameAtMs = 0
        awaitingServerSinceMs = nil
        stallFirstObservedAtMs = nil
        didForceReconnectForStall = false
        isStreamStalled = false
        lastInboundAtMs = 0
        isSocketStale = false
        didForceReconnectForSocketStale = false
    }

    /// Returns true when the stalled state transitioned back to healthy.
    @discardableResult
    public mutating func noteServerFrame(nowMs: Double) -> Bool {
        let safeNow = Self.resolvedNowMs(nowMs)
        lastServerFrameAtMs = safeNow
        lastInboundAtMs = safeNow
        stallFirstObservedAtMs = nil
        didForceReconnectForStall = false
        isSocketStale = false
        didForceReconnectForSocketStale = false
        if awaitingServerSinceMs != nil {
            awaitingServerSinceMs = safeNow
        }
        let changed = isStreamStalled
        isStreamStalled = false
        return changed
    }

    /// Tracks a connected socket with no valid inbound frames (captive portal, half-open
    /// Wi-Fi/cellular socket, suspended background path). Uses injected timestamps so tests
    /// and the 500 ms watchdog tick stay deterministic; a non-finite `nowMs` falls back to
    /// the monotonic uptime clock instead of wall-clock `Date`.
    private mutating func noteObservedInbound(_ observedInboundAtMs: Double?) {
        if let observedInboundAtMs,
           observedInboundAtMs.isFinite,
           observedInboundAtMs > 0 {
            lastInboundAtMs = max(lastInboundAtMs, observedInboundAtMs)
        }
    }

    private mutating func resetDisconnectedSocketState() -> SocketLivenessDecision {
        lastInboundAtMs = 0
        let changed = isSocketStale
        isSocketStale = false
        didForceReconnectForSocketStale = false
        return SocketLivenessDecision(
            stale: false,
            staleStateChanged: changed,
            shouldForceReconnect: false
        )
    }

    private func resolvedStaleThresholdMs(_ staleThresholdMs: Double?) -> Double {
        if let staleThresholdMs, staleThresholdMs.isFinite, staleThresholdMs > 0 {
            return staleThresholdMs
        }
        return socketStaleThresholdMs.isFinite && socketStaleThresholdMs > 0
            ? socketStaleThresholdMs
            : 35_000
    }

    private func resolvedForceDeadlineMs(
        _ forceReconnectAfterMs: Double?,
        validThreshold: Double
    ) -> Double {
        if let forceReconnectAfterMs, forceReconnectAfterMs.isFinite, forceReconnectAfterMs > 0 {
            return max(validThreshold, forceReconnectAfterMs)
        }
        return validThreshold
    }

    private mutating func evaluateConnectedSocketLiveness(
        safeNow: Double,
        staleThresholdMs: Double?,
        forceReconnectAfterMs: Double?
    ) -> SocketLivenessDecision {
        if lastInboundAtMs <= 0 {
            if lastServerFrameAtMs > 0 && lastServerFrameAtMs.isFinite {
                lastInboundAtMs = lastServerFrameAtMs
            } else {
                lastInboundAtMs = safeNow
            }
        }
        let validThreshold = resolvedStaleThresholdMs(staleThresholdMs)
        let forceDeadline = resolvedForceDeadlineMs(
            forceReconnectAfterMs,
            validThreshold: validThreshold
        )
        let elapsed = safeNow - lastInboundAtMs
        let stale = elapsed > validThreshold
        let changed = stale != isSocketStale
        if changed {
            isSocketStale = stale
        }
        var shouldForceReconnect = false
        if stale {
            if elapsed > forceDeadline && !didForceReconnectForSocketStale {
                didForceReconnectForSocketStale = true
                shouldForceReconnect = true
            }
        } else {
            didForceReconnectForSocketStale = false
        }
        return SocketLivenessDecision(
            stale: stale,
            staleStateChanged: changed,
            shouldForceReconnect: shouldForceReconnect
        )
    }

    @discardableResult
    public mutating func evaluateSocketLiveness(
        isConnected: Bool,
        lastInboundAtMs observedInboundAtMs: Double? = nil,
        nowMs: Double,
        staleThresholdMs: Double? = nil,
        forceReconnectAfterMs: Double? = nil
    ) -> SocketLivenessDecision {
        let safeNow = Self.resolvedNowMs(nowMs)
        noteObservedInbound(observedInboundAtMs)
        if !isConnected {
            return resetDisconnectedSocketState()
        }
        return evaluateConnectedSocketLiveness(
            safeNow: safeNow,
            staleThresholdMs: staleThresholdMs,
            forceReconnectAfterMs: forceReconnectAfterMs
        )
    }

    public mutating func evaluate(
        liveMode: String?,
        liveState: LiveStreamState,
        activeTurnsCount: Int,
        isVoiceDetected: Bool,
        nowMs: Double
    ) -> StreamWatchdogDecision {
        let safeNow = Self.resolvedNowMs(nowMs)

        guard liveMode != nil,
              liveState != .idle,
              liveState != .connecting,
              liveState != .reconnecting else {
            return clearStall()
        }

        // Only an active server-side translation or an in-flight turn means the server
        // owes us frames. Local RMS `isVoiceDetected` must NOT be treated as an expectation
        // of server output: in a car or noisy room, road/engine/AC noise can keep RMS high
        // while Soniox STT correctly suppresses non-speech and emits no transcript frames.
        // Trusting ambient RMS here caused healthy silent sessions to be force-reconnected
        // (close=1001) every ~22.5s (6s stall + 15s force delay). Truly dead/half-open
        // sockets are caught independently by `evaluateSocketLiveness` (WS ping/pong).
        // `isVoiceDetected` is intentionally retained in the signature for source compatibility.
        let expectingServerResponse =
            liveState == .translating ||
            activeTurnsCount > 0
        guard expectingServerResponse else {
            return clearStall()
        }

        if awaitingServerSinceMs == nil {
            awaitingServerSinceMs = safeNow
        }
        let baselineMs = max(lastServerFrameAtMs, awaitingServerSinceMs ?? safeNow)
        let stalled = (safeNow - baselineMs) > stallThresholdMs
        let stateChanged = stalled != isStreamStalled
        if stateChanged {
            isStreamStalled = stalled
        }
        var shouldForceReconnect = false
        if stalled {
            if stallFirstObservedAtMs == nil {
                stallFirstObservedAtMs = safeNow
            }
            if liveMode == "auto",
               let since = stallFirstObservedAtMs,
               (safeNow - since) >= forceReconnectAfterMs,
               !didForceReconnectForStall {
                didForceReconnectForStall = true
                shouldForceReconnect = true
            }
        } else {
            stallFirstObservedAtMs = nil
        }
        return StreamWatchdogDecision(
            stalled: stalled,
            stallStateChanged: stateChanged,
            shouldForceReconnect: shouldForceReconnect
        )
    }

    private mutating func clearStall() -> StreamWatchdogDecision {
        awaitingServerSinceMs = nil
        stallFirstObservedAtMs = nil
        let changed = isStreamStalled
        isStreamStalled = false
        return StreamWatchdogDecision(stalled: false, stallStateChanged: changed, shouldForceReconnect: false)
    }
}
