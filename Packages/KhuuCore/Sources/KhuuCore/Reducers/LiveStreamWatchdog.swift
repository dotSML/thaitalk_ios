import Foundation

public struct StreamWatchdogDecision: Sendable, Equatable {
    public var stalled: Bool
    public var stallStateChanged: Bool
    public var shouldForceReconnect: Bool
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

    public init() {}

    public mutating func reset() {
        lastServerFrameAtMs = 0
        awaitingServerSinceMs = nil
        stallFirstObservedAtMs = nil
        didForceReconnectForStall = false
        isStreamStalled = false
    }

    /// Returns true when the stalled state transitioned back to healthy.
    @discardableResult
    public mutating func noteServerFrame(nowMs: Double) -> Bool {
        let safeNow = nowMs.isFinite ? nowMs : Date().timeIntervalSince1970 * 1000
        lastServerFrameAtMs = safeNow
        stallFirstObservedAtMs = nil
        didForceReconnectForStall = false
        if awaitingServerSinceMs != nil {
            awaitingServerSinceMs = safeNow
        }
        let changed = isStreamStalled
        isStreamStalled = false
        return changed
    }

    public mutating func evaluate(
        liveMode: String?,
        liveState: LiveStreamState,
        activeTurnsCount: Int,
        isVoiceDetected: Bool,
        nowMs: Double
    ) -> StreamWatchdogDecision {
        let safeNow = nowMs.isFinite ? nowMs : Date().timeIntervalSince1970 * 1000

        func clearStall() -> StreamWatchdogDecision {
            awaitingServerSinceMs = nil
            stallFirstObservedAtMs = nil
            let changed = isStreamStalled
            isStreamStalled = false
            return StreamWatchdogDecision(stalled: false, stallStateChanged: changed, shouldForceReconnect: false)
        }

        guard liveMode != nil,
              liveState != .idle,
              liveState != .connecting,
              liveState != .reconnecting else {
            return clearStall()
        }

        let expectingServerResponse =
            liveState == .translating ||
            activeTurnsCount > 0 ||
            (liveMode == "auto" && liveState == .speaking && isVoiceDetected)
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
}
