import Foundation
import KhuuCore

/// Immutable state mirrored from the live translation session into the CarPlay app scene.
struct KhuuCarPlayAppState: Equatable, Sendable {
    let snapshot: CarPlaySurfaceSnapshot?
    let recentTurns: [ConversationTurn]
    let isSessionActive: Bool
    /// Monotonic revision of `recentTurns`. Non-zero lets streaming updates compare history
    /// in O(1) instead of deep-comparing the accumulated transcript array per partial token.
    let historyRevision: UInt64

    init(
        snapshot: CarPlaySurfaceSnapshot? = nil,
        recentTurns: [ConversationTurn] = [],
        isSessionActive: Bool = false,
        historyRevision: UInt64 = 0
    ) {
        self.snapshot = snapshot
        self.recentTurns = recentTurns
        self.isSessionActive = isSessionActive
        self.historyRevision = historyRevision
    }

    static let idle = KhuuCarPlayAppState()

    static func == (lhs: KhuuCarPlayAppState, rhs: KhuuCarPlayAppState) -> Bool {
        guard lhs.isSessionActive == rhs.isSessionActive,
              lhs.snapshot == rhs.snapshot else { return false }
        if lhs.historyRevision != 0 || rhs.historyRevision != 0 {
            return lhs.historyRevision == rhs.historyRevision
        }
        return lhs.recentTurns == rhs.recentTurns
    }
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
        historyRevision: UInt64 = 0
    ) {
        let next = KhuuCarPlayAppState(
            snapshot: snapshot,
            recentTurns: recentTurns,
            isSessionActive: isSessionActive,
            historyRevision: historyRevision
        )
        guard next != state else { return }
        state = next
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
        let historyUnchanged: Bool
        if next.historyRevision != 0 || lastDeliveredState.historyRevision != 0 {
            historyUnchanged = next.historyRevision == lastDeliveredState.historyRevision
        } else {
            historyUnchanged = next.recentTurns == lastDeliveredState.recentTurns
        }
        let isStreamingPartial = next.isSessionActive
            && next.snapshot?.isStreamingPartial == true
            && historyUnchanged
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
