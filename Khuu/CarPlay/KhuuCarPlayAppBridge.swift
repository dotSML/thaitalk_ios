import Foundation
import KhuuCore

/// Immutable state mirrored from the live translation session into the CarPlay app scene.
struct KhuuCarPlayAppState: Equatable, Sendable {
    let snapshot: CarPlaySurfaceSnapshot?
    let recentTurns: [ConversationTurn]
    let isSessionActive: Bool
    let turnsRevision: UInt64

    init(
        snapshot: CarPlaySurfaceSnapshot? = nil,
        recentTurns: [ConversationTurn] = [],
        isSessionActive: Bool = false,
        turnsRevision: UInt64 = 0
    ) {
        self.snapshot = snapshot
        self.recentTurns = recentTurns
        self.isSessionActive = isSessionActive
        self.turnsRevision = turnsRevision
    }

    static func == (lhs: KhuuCarPlayAppState, rhs: KhuuCarPlayAppState) -> Bool {
        guard lhs.snapshot == rhs.snapshot,
              lhs.isSessionActive == rhs.isSessionActive else {
            return false
        }
        if lhs.turnsRevision != 0 || rhs.turnsRevision != 0 {
            return lhs.turnsRevision == rhs.turnsRevision
        }
        // Preserve deep-equality ergonomics for callers/tests that omit turnsRevision.
        return lhs.recentTurns == rhs.recentTurns
    }

    static let idle = KhuuCarPlayAppState()
}

/// In-process bridge between `ConversationViewModel` and the CarPlay scene delegate.
/// Both run in the same app process, so no App Groups or IPC are required.
@MainActor
final class KhuuCarPlayAppBridge {
    static let shared = KhuuCarPlayAppBridge()

    private(set) var state: KhuuCarPlayAppState = .idle
    private var observers: [UUID: (KhuuCarPlayAppState) -> Void] = [:]
    private var lastDeliveredState: KhuuCarPlayAppState = .idle
    private var lastDeliveredAtMs: Double = 0
    private var trailingTask: Task<Void, Never>?
    /// Coalesce partial transcript bursts to ~6-7 Hz (near the phone screen's live cadence).
    nonisolated static let minStreamingIntervalMs: Double = 150

    init() {}

    func update(
        snapshot: CarPlaySurfaceSnapshot?,
        recentTurns: [ConversationTurn],
        isSessionActive: Bool,
        turnsRevision: UInt64 = 0
    ) {
        let next = KhuuCarPlayAppState(
            snapshot: snapshot,
            recentTurns: recentTurns,
            isSessionActive: isSessionActive,
            turnsRevision: turnsRevision
        )
        guard next != state else { return }
        state = next
        guard !observers.isEmpty else {
            // No CarPlay template scene is open: avoid scheduling background throttle tasks
            // or comparing turn arrays on every streaming partial.
            lastDeliveredState = next
            trailingTask?.cancel()
            trailingTask = nil
            return
        }
        scheduleDelivery(for: next)
    }

    @discardableResult
    func addObserver(_ observer: @escaping (KhuuCarPlayAppState) -> Void) -> UUID {
        let id = UUID()
        observers[id] = observer
        return id
    }

    func removeObserver(_ id: UUID) {
        observers.removeValue(forKey: id)
    }

    private func scheduleDelivery(for next: KhuuCarPlayAppState) {
        let nowMs = ProcessInfo.processInfo.systemUptime * 1000.0
        let turnsChanged: Bool
        if next.turnsRevision != 0 || lastDeliveredState.turnsRevision != 0 {
            turnsChanged = next.turnsRevision != lastDeliveredState.turnsRevision
        } else {
            turnsChanged = next.recentTurns != lastDeliveredState.recentTurns
        }
        let isStreamingPartial = next.isSessionActive
            && next.snapshot?.isStreamingPartial == true
            && !turnsChanged
        if !isStreamingPartial || lastDeliveredAtMs == 0 || nowMs - lastDeliveredAtMs >= Self.minStreamingIntervalMs {
            trailingTask?.cancel()
            trailingTask = nil
            deliver(next, nowMs: nowMs)
            return
        }
        guard trailingTask == nil else { return }
        let delayMs = max(20, Self.minStreamingIntervalMs - (nowMs - lastDeliveredAtMs))
        trailingTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(Int(delayMs)))
            guard !Task.isCancelled, let self else { return }
            self.trailingTask = nil
            guard self.state != self.lastDeliveredState else { return }
            self.deliver(self.state, nowMs: ProcessInfo.processInfo.systemUptime * 1000.0)
        }
    }

    private func deliver(_ next: KhuuCarPlayAppState, nowMs: Double) {
        lastDeliveredState = next
        lastDeliveredAtMs = nowMs
        for observer in Array(observers.values) {
            observer(next)
        }
    }
}
