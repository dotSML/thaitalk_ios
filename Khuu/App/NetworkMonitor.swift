import Foundation
import Network
import Observation
import UIKit

public enum NetworkInterfaceKind: String, Sendable, Equatable {
    case wifi
    case cellular
    case wired
    case other
    case offline
}

/// Observes device network reachability via `NWPathMonitor` for offline UI and instant WebSocket recovery.
@MainActor
@Observable
public final class NetworkMonitor {
    public private(set) var isConnected: Bool = false
    public private(set) var interfaceKind: NetworkInterfaceKind = .offline
    /// Primary active interface name (e.g. `en0` / `pdp_ip0`) to detect VPN/SSID handovers.
    public private(set) var primaryInterfaceName: String = ""
    public private(set) var hasReceivedInitialPath: Bool = false

    public var isOnline: Bool { isConnected }
    public var onBecameOnline: (() -> Void)?
    public var onBecameOffline: (() -> Void)?
    public var onInterfaceChanged: ((NetworkInterfaceKind) -> Void)?
    public var onForegroundResume: (() -> Void)?

    private struct PathSnapshot: Sendable {
        let satisfied: Bool
        let kind: NetworkInterfaceKind
        let primaryInterfaceName: String

        init(path: NWPath) {
            satisfied = (path.status == .satisfied)
            if !satisfied {
                kind = .offline
            } else if path.usesInterfaceType(.wifi) {
                kind = .wifi
            } else if path.usesInterfaceType(.cellular) {
                kind = .cellular
            } else if path.usesInterfaceType(.wiredEthernet) {
                kind = .wired
            } else {
                kind = .other
            }
            let interfaces = path.availableInterfaces
            switch kind {
            case .wifi:
                primaryInterfaceName = (interfaces.first(where: { $0.type == .wifi }) ?? interfaces.first)?.name ?? ""
            case .cellular:
                primaryInterfaceName = (interfaces.first(where: { $0.type == .cellular }) ?? interfaces.first)?.name ?? ""
            case .wired:
                primaryInterfaceName = (interfaces.first(where: { $0.type == .wiredEthernet }) ?? interfaces.first)?.name ?? ""
            case .other:
                primaryInterfaceName = interfaces.first?.name ?? ""
            case .offline:
                primaryInterfaceName = ""
            }
        }

        init(satisfied: Bool, kind: NetworkInterfaceKind, primaryInterfaceName: String) {
            self.satisfied = satisfied
            self.kind = kind
            self.primaryInterfaceName = primaryInterfaceName
        }
    }

    private static let handoffDebounceMs = 350
    private static let initialPathPollStepMs = 50

    private let monitor = NWPathMonitor()
    private let queue = DispatchQueue(label: "ee.personal.khuu.network-monitor")
    private var pathSequence: UInt64 = 0
    @ObservationIgnored private var debounceTask: Task<Void, Never>?
    private var wasBackgrounded: Bool = false
    @ObservationIgnored private nonisolated(unsafe) var foregroundObserver: NSObjectProtocol?
    @ObservationIgnored private nonisolated(unsafe) var backgroundObserver: NSObjectProtocol?

    public init() {
        monitor.pathUpdateHandler = { [weak self] path in
            let snapshot = PathSnapshot(path: path)
            Task { @MainActor [weak self] in
                self?.enqueuePathUpdate(snapshot)
            }
        }
        foregroundObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.willEnterForegroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.handleWillEnterForeground()
            }
        }
        backgroundObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.wasBackgrounded = true
            }
        }
        monitor.start(queue: queue)
    }

    private func handleWillEnterForeground() {
        let needsSocketRefresh = wasBackgrounded
        wasBackgrounded = false
        // A momentary background suspension can leave a WebSocket half-open while
        // NWPathMonitor reports no interface change. Signal a foreground resume so
        // consumers can probe liveness instead of tearing down a healthy socket.
        guard needsSocketRefresh, hasReceivedInitialPath, isConnected else { return }
        onForegroundResume?()
    }

    private func enqueuePathUpdate(_ snapshot: PathSnapshot) {
        pathSequence &+= 1
        let seq = pathSequence
        debounceTask?.cancel()
        debounceTask = nil
        // Cold-start path snapshot applies immediately so the first socket/UI decision
        // never waits out the 350 ms handoff debounce.
        if !hasReceivedInitialPath {
            applyPath(snapshot)
            return
        }
        debounceTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(Self.handoffDebounceMs))
            guard !Task.isCancelled, let self, self.pathSequence == seq else { return }
            self.applyPath(snapshot)
        }
    }

    private func applyPath(_ snapshot: PathSnapshot) {
        let wasConnected = isConnected
        let prevKind = interfaceKind
        let prevPrimary = primaryInterfaceName
        let isFirstPath = !hasReceivedInitialPath
        hasReceivedInitialPath = true
        isConnected = snapshot.satisfied
        interfaceKind = snapshot.kind
        primaryInterfaceName = snapshot.primaryInterfaceName

        guard !isFirstPath else { return }

        if wasConnected && !snapshot.satisfied {
            onBecameOffline?()
        } else if !wasConnected && snapshot.satisfied {
            onBecameOnline?()
        } else if wasConnected && snapshot.satisfied &&
                    (prevKind != snapshot.kind ||
                     prevPrimary != snapshot.primaryInterfaceName) {
            onInterfaceChanged?(snapshot.kind)
        }
    }

    /// Test seam: applies a deterministic path snapshot without waiting for NWPathMonitor debounce.
    internal func applyPathSnapshotForTesting(
        satisfied: Bool,
        kind: NetworkInterfaceKind,
        primaryInterfaceName: String
    ) {
        applyPath(PathSnapshot(
            satisfied: satisfied,
            kind: kind,
            primaryInterfaceName: primaryInterfaceName
        ))
    }

    /// Test seam: routes through the real initial-path immediate / subsequent-path debounce scheduler.
    internal func ingestPathSnapshotForTesting(
        satisfied: Bool,
        kind: NetworkInterfaceKind,
        primaryInterfaceName: String
    ) {
        enqueuePathUpdate(PathSnapshot(
            satisfied: satisfied,
            kind: kind,
            primaryInterfaceName: primaryInterfaceName
        ))
    }

    /// Test seam: simulates background -> foreground resume without UIApplication notifications.
    internal func simulateForegroundResumeForTesting() {
        wasBackgrounded = true
        handleWillEnterForeground()
    }

    /// Waits briefly for the first NWPathMonitor snapshot, which is debounced, so cold-start
    /// actions do not misclassify the device as offline before any path has arrived.
    public func waitForInitialPath(maxWaitMs: Int = 1_500) async {
        guard !hasReceivedInitialPath else { return }
        let stepMs = Self.initialPathPollStepMs
        let iterations = max(1, maxWaitMs / stepMs)
        for _ in 0..<iterations {
            guard !hasReceivedInitialPath, !Task.isCancelled else { return }
            try? await Task.sleep(for: .milliseconds(stepMs))
        }
    }

    deinit {
        if let foregroundObserver {
            NotificationCenter.default.removeObserver(foregroundObserver)
        }
        if let backgroundObserver {
            NotificationCenter.default.removeObserver(backgroundObserver)
        }
        monitor.cancel()
    }
}
