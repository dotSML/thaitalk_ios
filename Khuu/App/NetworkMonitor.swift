import Foundation
import Network
import Observation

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
    public var onInterfaceChanged: ((NetworkInterfaceKind) -> Void)?

    private struct PathSnapshot: Sendable {
        let satisfied: Bool
        let kind: NetworkInterfaceKind
        let primaryInterfaceName: String
        let interfaceSignature: String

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
            primaryInterfaceName = (interfaces.first(where: {
                $0.type == .wifi || $0.type == .cellular || $0.type == .wiredEthernet
            }) ?? interfaces.first)?.name ?? ""
            interfaceSignature = interfaces
                .map { "\(Self.interfaceTypeLabel($0.type)):\($0.name)" }
                .sorted()
                .joined(separator: ",")
        }

        private static func interfaceTypeLabel(_ type: NWInterface.InterfaceType) -> String {
            switch type {
            case .wifi: return "wifi"
            case .cellular: return "cellular"
            case .wiredEthernet: return "wired"
            case .loopback: return "loopback"
            case .other: return "other"
            @unknown default: return "unknown"
            }
        }
    }

    private let monitor = NWPathMonitor()
    private let queue = DispatchQueue(label: "ee.personal.khuu.network-monitor")
    private var pathSequence: UInt64 = 0
    private var debounceTask: Task<Void, Never>?

    public init() {
        monitor.pathUpdateHandler = { [weak self] path in
            let snapshot = PathSnapshot(path: path)
            Task { @MainActor [weak self] in
                self?.enqueuePathUpdate(snapshot)
            }
        }
        monitor.start(queue: queue)
    }

    private func enqueuePathUpdate(_ snapshot: PathSnapshot) {
        pathSequence &+= 1
        let seq = pathSequence
        debounceTask?.cancel()
        debounceTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(350))
            guard !Task.isCancelled, let self, self.pathSequence == seq else { return }
            self.applyPath(snapshot)
        }
    }

    private func applyPath(_ snapshot: PathSnapshot) {
        let wasConnected = isConnected
        let prevKind = interfaceKind
        let prevPrimary = primaryInterfaceName
        let prevSignature = lastInterfaceSignature
        let isFirstPath = !hasReceivedInitialPath
        hasReceivedInitialPath = true
        isConnected = snapshot.satisfied
        interfaceKind = snapshot.kind
        primaryInterfaceName = snapshot.primaryInterfaceName
        lastInterfaceSignature = snapshot.interfaceSignature

        guard !isFirstPath else { return }

        if !wasConnected && snapshot.satisfied {
            onBecameOnline?()
        } else if snapshot.satisfied &&
                    (prevKind != snapshot.kind ||
                     prevPrimary != snapshot.primaryInterfaceName ||
                     prevSignature != snapshot.interfaceSignature) {
            onInterfaceChanged?(snapshot.kind)
        }
    }

    private var lastInterfaceSignature: String = ""

    /// Waits briefly for the first NWPathMonitor snapshot, which is debounced, so cold-start
    /// actions do not misclassify the device as offline before any path has arrived.
    public func waitForInitialPath(maxWaitMs: Int = 1_500) async {
        guard !hasReceivedInitialPath else { return }
        let stepMs = 50
        let iterations = max(1, maxWaitMs / stepMs)
        for _ in 0..<iterations {
            guard !hasReceivedInitialPath, !Task.isCancelled else { return }
            try? await Task.sleep(for: .milliseconds(stepMs))
        }
    }

    deinit {
        monitor.cancel()
    }
}
