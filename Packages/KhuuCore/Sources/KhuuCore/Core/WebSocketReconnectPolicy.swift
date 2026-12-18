import Foundation

/// Shared stability guards for WebSocket auto-reconnect in the Live and Walkie clients.
///
/// Resetting the retry budget on the first `ready` / `snapshot` frame lets a server that
/// accepts and immediately drops connections loop forever. Only resetting the budget after
/// a stably connected window keeps retries bounded while a connection is flapping, and the
/// force-reconnect cooldown prevents network/route change bursts from thrashing the socket.
public struct WebSocketReconnectPolicy: Sendable, Equatable {
    public static let stableConnectionResetSeconds: Double = 10.0
    public static let forceReconnectCooldownSeconds: Double = 1.5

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
}
