import Foundation

/// Shared stability guards and terminal-state policy for WebSocket auto-reconnect in the
/// Live and Walkie clients.
///
/// Resetting the retry budget on the first `ready` / `snapshot` frame lets a server that
/// accepts and immediately drops connections loop forever. Only resetting the budget after
/// a stably connected window keeps retries bounded while a connection is flapping, and the
/// force-reconnect cooldown prevents network/route change bursts from thrashing the socket.
public struct WebSocketReconnectPolicy: Sendable, Equatable {
    public static let stableConnectionResetSeconds: Double = 10.0
    public static let forceReconnectCooldownSeconds: Double = 1.5
    /// Shorter coalescing window for active network handovers (Wi-Fi <-> cellular) so a
    /// rapid flapping burst does not tear down and rebuild the socket on every path update.
    public static let networkTransitionCooldownSeconds: Double = 0.75
    /// Upper bound on how long a socket may take to connect/upgrade.
    public static let connectTimeoutSeconds: Double = 15.0
    /// Upper bound on how long a connected socket may wait for its app handshake (`ready` / `snapshot`).
    public static let handshakeTimeoutSeconds: Double = 12.0

    private static let defaultMaxBackoffSeconds = 12.0
    private static let backoffGrowthFactor = 1.6
    private static let defaultJitterRange = 0.8...1.2
    private static let jitterLowerClamp = 0.5
    private static let jitterUpperClamp = 1.5

    public init() {}

    public static func shouldResetAttemptBudget(
        connectedAtUptime: Double,
        failedAtUptime: Double,
        stableSeconds: Double = stableConnectionResetSeconds
    ) -> Bool {
        guard connectedAtUptime > 0,
              connectedAtUptime.isFinite,
              failedAtUptime.isFinite else { return false }
        return (failedAtUptime - connectedAtUptime) >= max(0, stableSeconds)
    }

    public static func shouldAllowForceReconnect(
        lastForceReconnectUptime: Double,
        nowUptime: Double,
        cooldownSeconds: Double = forceReconnectCooldownSeconds
    ) -> Bool {
        guard lastForceReconnectUptime > 0,
              lastForceReconnectUptime.isFinite,
              nowUptime.isFinite else { return true }
        return (nowUptime - lastForceReconnectUptime) >= max(0, cooldownSeconds)
    }

    /// Jittered exponential backoff shared by Live (12s cap) and Walkie (15s cap).
    public static func backoffSeconds(
        attempt: Int,
        maxDelaySeconds: Double,
        jitterFactor: Double? = nil
    ) -> Double {
        let safeMax = (maxDelaySeconds.isFinite && maxDelaySeconds > 0)
            ? maxDelaySeconds
            : defaultMaxBackoffSeconds
        let base = min(safeMax, pow(backoffGrowthFactor, Double(max(1, attempt))))
        let jitter = jitterFactor ?? Double.random(in: defaultJitterRange)
        let safeJitter = jitter.isFinite ? jitter : 1.0
        return base * max(jitterLowerClamp, min(jitterUpperClamp, safeJitter))
    }

    /// Returns true once a connect/handshake has waited at or past its deadline. Invalid or
    /// future clocks fail closed so a bad clock value cannot force an endless timeout loop.
    public static func hasTimedOut(
        startedAtUptime: Double,
        nowUptime: Double,
        timeoutSeconds: Double
    ) -> Bool {
        guard startedAtUptime > 0,
              startedAtUptime.isFinite,
              nowUptime.isFinite,
              timeoutSeconds.isFinite,
              timeoutSeconds >= 0 else { return false }
        return (nowUptime - startedAtUptime) >= timeoutSeconds
    }

    public static func connectTimedOut(
        startedAtUptime: Double,
        nowUptime: Double
    ) -> Bool {
        hasTimedOut(
            startedAtUptime: startedAtUptime,
            nowUptime: nowUptime,
            timeoutSeconds: connectTimeoutSeconds
        )
    }

    public static func handshakeTimedOut(
        startedAtUptime: Double,
        nowUptime: Double
    ) -> Bool {
        hasTimedOut(
            startedAtUptime: startedAtUptime,
            nowUptime: nowUptime,
            timeoutSeconds: handshakeTimeoutSeconds
        )
    }

    /// Classifies transport failures that mean the device has no usable network path rather
    /// than a degraded/unreachable server, so terminal snapshots can surface `.offline` vs `.degraded`.
    public static func isOfflineError(_ error: Error) -> Bool {
        let nsError = error as NSError
        guard nsError.domain == NSURLErrorDomain else { return false }
        return isOfflineURLErrorCode(nsError.code)
    }

    public static func isOfflineURLErrorCode(_ rawValue: Int) -> Bool {
        switch URLError.Code(rawValue: rawValue) {
        case .notConnectedToInternet,
             .networkConnectionLost,
             .dataNotAllowed,
             .internationalRoamingOff,
             .callIsActive:
            return true
        default:
            return false
        }
    }

    /// Pure reconnect-budget transition used by both clients. Attempts are 1-based; a failed
    /// connection that stayed healthy for the stability window resets the budget before deciding.
    ///
    /// Exhausting the budget returns a terminal `.degraded` (server unreachable) or `.offline`
    /// (no network path) phase with `shouldClearTransientState` so session stores can clear
    /// wedged connecting/finishing spinners instead of waiting forever.
    public static func reconnectDecision(
        attempt: Int,
        maxAttempts: Int,
        connectedAtUptime: Double,
        failedAtUptime: Double,
        hasConnectivity: Bool = true,
        reason: String? = nil
    ) -> WebSocketReconnectDecision {
        let safeAttempt = max(0, attempt)
        let safeMaxAttempts = max(0, maxAttempts)
        let resetsBudget = shouldResetAttemptBudget(
            connectedAtUptime: connectedAtUptime,
            failedAtUptime: failedAtUptime
        )
        let effectiveAttempt = resetsBudget ? 0 : safeAttempt
        if effectiveAttempt < safeMaxAttempts {
            return WebSocketReconnectDecision(
                shouldRetry: true,
                nextAttempt: effectiveAttempt + 1,
                phase: .reconnecting,
                isTerminal: false,
                shouldClearTransientState: false,
                message: nil
            )
        }
        return WebSocketReconnectDecision(
            shouldRetry: false,
            nextAttempt: effectiveAttempt,
            phase: hasConnectivity ? .degraded : .offline,
            isTerminal: true,
            shouldClearTransientState: true,
            message: terminalMessage(reason: reason, hasConnectivity: hasConnectivity)
        )
    }

    private static func terminalMessage(reason: String?, hasConnectivity: Bool) -> String {
        let trimmedReason = reason?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let trimmedReason, !trimmedReason.isEmpty {
            return trimmedReason
        } else if hasConnectivity {
            return "Connection lost. Unable to reconnect."
        } else {
            return "You're offline. Waiting for network."
        }
    }
}

/// Coarse recovery phase shared by the Live and Walkie WebSocket clients.
public enum WebSocketRecoveryPhase: String, Sendable, Equatable {
    case idle
    case connecting
    case connected
    case reconnecting
    case degraded
    case offline

    public var isTerminal: Bool {
        self == .degraded || self == .offline
    }

    public var isRecovering: Bool {
        self == .connecting || self == .reconnecting
    }
}

/// Additive state snapshot delivered through `onRecoveryStateChange` / `currentRecoverySnapshot()`.
/// `shouldClearTransientState` is the explicit signal for session stores to clear wedged
/// connecting/finishing spinners when a reconnect budget is exhausted or the socket closes.
public struct WebSocketRecoverySnapshot: Sendable, Equatable {
    public let phase: WebSocketRecoveryPhase
    public let attempt: Int
    public let maxAttempts: Int
    public let retryDelaySeconds: Double?
    public let isTerminal: Bool
    public let shouldClearTransientState: Bool
    public let message: String?
    public let isRetryableDegraded: Bool

    public init(
        phase: WebSocketRecoveryPhase,
        attempt: Int = 0,
        maxAttempts: Int = 0,
        retryDelaySeconds: Double? = nil,
        isTerminal: Bool? = nil,
        shouldClearTransientState: Bool? = nil,
        message: String? = nil,
        isRetryableDegraded: Bool = false
    ) {
        self.phase = phase
        self.attempt = max(0, attempt)
        self.maxAttempts = max(0, maxAttempts)
        self.retryDelaySeconds = retryDelaySeconds
        self.isTerminal = isTerminal ?? phase.isTerminal
        self.shouldClearTransientState = shouldClearTransientState
            ?? (phase.isTerminal || phase == .idle)
        self.message = message
        self.isRetryableDegraded = isRetryableDegraded
    }
}

/// Result of evaluating one failed reconnect attempt against the shared retry budget.
public struct WebSocketReconnectDecision: Sendable, Equatable {
    public let shouldRetry: Bool
    public let nextAttempt: Int
    public let phase: WebSocketRecoveryPhase
    public let isTerminal: Bool
    public let shouldClearTransientState: Bool
    public let message: String?

    public init(
        shouldRetry: Bool,
        nextAttempt: Int,
        phase: WebSocketRecoveryPhase,
        isTerminal: Bool,
        shouldClearTransientState: Bool,
        message: String?
    ) {
        self.shouldRetry = shouldRetry
        self.nextAttempt = max(0, nextAttempt)
        self.phase = phase
        self.isTerminal = isTerminal
        self.shouldClearTransientState = shouldClearTransientState
        self.message = message
    }
}
